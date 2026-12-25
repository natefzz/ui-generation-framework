"""Contract and local HTTP integration tests for the project-owned adapter."""
import ast
import copy
import datetime
import http.server
import io
import json
import runpy
from pathlib import Path
import sys
import textwrap
import threading
import time
import unittest
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'agents'))
from protocol_bridge import (to_openai_request, from_openai_response, tool_name_aliases,
                             wire_tool_name, AnthropicStream, iter_openai_sse)


def events(wire):
    return [json.loads(line[6:]) for line in wire.decode().splitlines() if line.startswith('data: ')]


def completion(content='Complete', calls=None, reason='stop'):
    return {'choices': [{'index': 0, 'message': {'content': content, 'tool_calls': calls or []},
                         'finish_reason': reason}],
            'usage': {'prompt_tokens': 100, 'completion_tokens': 12, 'prompt_tokens_details': {'cached_tokens': 30}}}


def chunk(delta=None, reason=None):
    return {'choices': [{'index': 0, 'delta': delta or {}, 'finish_reason': reason}]}


def tool(index, args, name=None, call_id=None):
    call = {'index': index, 'function': {'arguments': args}}
    if name is not None: call['function']['name'] = name
    if call_id is not None: call['id'] = call_id
    return call


class Conversion(unittest.TestCase):
    def test_worker_imports_project_adapter(self):
        worker = runpy.run_path(str(ROOT / 'agents/run_claude.py'))
        self.assertIs(worker['to_openai_request'], to_openai_request)
        self.assertIs(worker['AnthropicStream'], AnthropicStream)

    def test_history_schemas_names_and_immutability(self):
        name = 'mcp__' + 'long_tool_' * 10
        schema = {'type': 'object', 'properties': {'count': {'type': 'integer', 'minimum': 1}},
                  'required': ['count'], 'additionalProperties': False}
        request = {'model': 'test', 'system': [{'type': 'text', 'text': 'system'}],
                   'tools': [{'name': name, 'input_schema': schema}],
                   'tool_choice': {'type': 'tool', 'name': name, 'disable_parallel_tool_use': True},
                   'messages': [
                       {'role': 'user', 'content': 'do it'},
                       {'role': 'assistant', 'content': [{'type': 'text', 'text': 'working'},
                           {'type': 'tool_use', 'id': 'c1', 'name': name, 'input': {'count': 2}},
                           {'type': 'tool_use', 'id': 'c2', 'name': name, 'input': {'count': 3}}]},
                       {'role': 'user', 'content': [
                           {'type': 'tool_result', 'tool_use_id': 'c1', 'content': 'ok'},
                           {'type': 'tool_result', 'tool_use_id': 'c2', 'is_error': True, 'content': 'failed'},
                           {'type': 'text', 'text': 'continue'}]}]}
        before = copy.deepcopy(request)
        result = to_openai_request(request)
        self.assertEqual(request, before)
        self.assertEqual(result['tools'][0]['function']['parameters'], schema)
        short = result['tools'][0]['function']['name']
        self.assertLessEqual(len(short), 64)
        self.assertEqual(result['tool_choice']['function']['name'], short)
        self.assertFalse(result['parallel_tool_calls'])
        self.assertEqual([m['role'] for m in result['messages']], ['system', 'user', 'assistant', 'tool', 'tool', 'user'])
        self.assertEqual([c['id'] for c in result['messages'][2]['tool_calls']], ['c1', 'c2'])
        self.assertEqual(result['messages'][3]['tool_call_id'], 'c1')
        self.assertIn('failed', result['messages'][4]['content'])
        restored = from_openai_response(completion(None, [{'id': 'c3', 'function': {'name': short, 'arguments': '{"count":4}'}}], 'tool_calls'), model='test', aliases=tool_name_aliases(request['tools']))
        self.assertEqual(restored['content'][0], {'type': 'tool_use', 'id': 'c3', 'name': name, 'input': {'count': 4}})
        self.assertEqual(restored['stop_reason'], 'tool_use')
        with self.assertRaises(ValueError):
            tool_name_aliases([{'name': name}, {'name': short}])

    def test_images_system_and_parameters(self):
        request = {'system': 'first', 'messages': [
            {'role': 'user', 'content': [{'type': 'text', 'text': 'see'},
                {'type': 'image', 'source': {'type': 'base64', 'media_type': 'image/png', 'data': 'abc'}},
                {'type': 'image', 'source': {'type': 'url', 'url': 'https://example.com/a.png'}}]},
            {'role': 'system', 'content': 'second'}], 'stream': True, 'max_tokens': 2048,
            'stop_sequences': ['END'], 'metadata': {'user_id': 'u'},
            'thinking': {'type': 'enabled', 'budget_tokens': 20000}, 'temperature': 0.3}
        body = to_openai_request(request)
        self.assertEqual(body['messages'][0], {'role': 'system', 'content': 'first\nsecond'})
        self.assertEqual(body['messages'][1]['content'][1]['image_url']['url'], 'data:image/png;base64,abc')
        self.assertEqual(body['stop'], ['END'])
        self.assertEqual(body['user'], 'u')
        self.assertEqual(body['max_tokens'], 2048)
        self.assertEqual(body['reasoning_effort'], 'high')
        self.assertNotIn('thinking', body)
        self.assertNotIn('metadata', body)

    def test_usage_stops_and_invalid_responses(self):
        response = from_openai_response(completion(), model='test')
        self.assertEqual(response['usage'], {'input_tokens': 70, 'output_tokens': 12, 'cache_read_input_tokens': 30, 'cache_creation_input_tokens': 0})
        self.assertEqual(response['content'], [{'type': 'text', 'text': 'Complete'}])
        for reason, expected in [('stop', 'end_turn'), ('length', 'max_tokens'), ('content_filter', 'refusal')]:
            self.assertEqual(from_openai_response(completion(reason=reason), model='test')['stop_reason'], expected)
        for arguments in ['{"broken":', '[]']:
            with self.assertRaises(ValueError):
                from_openai_response(completion(None, [{'id': 'c', 'function': {'name': 'Write', 'arguments': arguments}}]), model='test')
        with self.assertRaises(ValueError):
            from_openai_response({'choices': []}, model='test')
        with self.assertRaises(ValueError):
            from_openai_response({'error': {'message': 'failed'}}, model='test')

    def test_reasoning_structured_output_and_unsupported_content(self):
        result = to_openai_request({'output_config': {'effort': 'high', 'format': {'type': 'json_schema', 'schema': {'type': 'object'}}},
            'messages': [{'role': 'assistant', 'content': [{'type': 'thinking', 'thinking': 'plan'}, {'type': 'text', 'text': 'answer'}]}]})
        self.assertEqual(result['reasoning_effort'], 'high')
        self.assertEqual(result['messages'][0]['reasoning_content'], 'plan')
        self.assertEqual(result['response_format']['json_schema']['schema'], {'type': 'object'})
        for block in [{'type': 'document'}, {'type': 'server_tool_use'}, {'type': 'redacted_thinking'}]:
            with self.assertRaises(ValueError):
                to_openai_request({'messages': [{'role': 'assistant', 'content': [block]}]})

    def test_stream_interleaved_parallel_tools_and_late_usage(self):
        stream = AnthropicStream(model='test', aliases={'Short': 'original'})
        wire = [stream.start()]
        for item in [chunk({'reasoning_content': 'plan'}), chunk({'content': 'Run first'}),
                     chunk({'tool_calls': [tool(1, '{"b":', 'Short', 'c2'), tool(0, '{"a":', 'Write', 'c1')]}),
                     chunk({'tool_calls': [tool(0, '1}'), tool(1, '2}')]}),
                     chunk(reason='tool_calls'), {'choices': [], 'usage': completion()['usage']}]:
            wire.extend(stream.feed(item))
        wire.extend(stream.finish())
        decoded = events(b''.join(wire))
        self.assertEqual(decoded[0]['type'], 'message_start')
        self.assertEqual(decoded[-1]['type'], 'message_stop')
        blocks = [e for e in decoded if e['type'] == 'content_block_start']
        self.assertEqual([e['content_block']['type'] for e in blocks], ['thinking', 'text', 'tool_use', 'tool_use'])
        self.assertEqual([e['content_block']['id'] for e in blocks[2:]], ['c1', 'c2'])
        self.assertEqual(blocks[-1]['content_block']['name'], 'original')
        args = [e['delta']['partial_json'] for e in decoded if e.get('delta', {}).get('type') == 'input_json_delta']
        self.assertEqual([json.loads(v) for v in args], [{'a': 1}, {'b': 2}])
        self.assertEqual(decoded[-2]['delta']['stop_reason'], 'tool_use')
        self.assertEqual(decoded[-2]['usage']['input_tokens'], 70)
        self.assertEqual(stream.input_tokens + stream.usage['cache_read_input_tokens'], 100)
        opened = None
        for event in decoded:
            if event['type'] == 'content_block_start':
                self.assertIsNone(opened)
                opened = event['index']
            elif event['type'] == 'content_block_delta': self.assertEqual(event['index'], opened)
            elif event['type'] == 'content_block_stop':
                self.assertEqual(event['index'], opened)
                opened = None
        self.assertIsNone(opened)

    def test_stream_text_is_incremental_and_request_local(self):
        stream = AnthropicStream(model='test')
        stream.start()
        self.assertIn('text_delta', b''.join(stream.feed(chunk({'content': 'hello'}))).decode())
        stream.feed(chunk(reason='length'))
        self.assertEqual(events(b''.join(stream.finish()))[-2]['delta']['stop_reason'], 'max_tokens')
        other = AnthropicStream(model='other')
        other.start(); other.feed(chunk(reason='stop'))
        self.assertEqual(other.calls, {})
        self.assertEqual(other.input_tokens, 0)
        other.finish()

    def test_stream_errors_do_not_become_success(self):
        for pieces in [[], [chunk({'tool_calls': [tool(0, '{', 'Write', 'c')]}, 'tool_calls')],
                       [chunk({'tool_calls': [tool(0, '{}')]}, 'tool_calls')]]:
            stream = AnthropicStream(model='test'); stream.start()
            for piece in pieces: stream.feed(piece)
            with self.assertRaises(ValueError): stream.finish()
        stream = AnthropicStream(model='test'); stream.start()
        with self.assertRaises(ValueError): stream.feed({'error': {'message': 'failed'}})

    def test_sse_framing(self):
        data = b': ping\r\nevent: completion\r\ndata: {"choices":\r\ndata: []}\r\n\r\ndata:[DONE]\r\n\r\n'
        self.assertEqual(list(iter_openai_sse(io.BytesIO(data))), [{'choices': []}])
        with self.assertRaises(ValueError): list(iter_openai_sse([b'data: {"choices":[]}']))


class Gateway(unittest.TestCase):
    """Exercise the worker's real HTTP handler with a local mock upstream."""
    def test_real_gateway_roundtrip_and_stream_error(self):
        captured, emitted = [], []
        class Upstream(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args): pass
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['content-length'])))
                captured.append((body, self.headers.get('authorization')))
                call = {'id': 'call-write', 'type': 'function', 'function': {'name': 'Write', 'arguments': '{"path":"app"}'}}
                has_result = any(m['role'] == 'tool' for m in body['messages'])
                result = completion('done' if has_result else None, [] if has_result else [call], 'stop' if has_result else 'tool_calls')
                if body.get('stream'):
                    self.send_response(200); self.send_header('content-type', 'text/event-stream'); self.end_headers()
                    pieces = [chunk({'content': 'hello'})] if body['model'] == 'broken' else [
                        chunk({'tool_calls': [tool(0, '{"path":', 'Write', 'call-write')]}),
                        chunk({'tool_calls': [tool(0, '"app"}')]}), chunk(reason='tool_calls'),
                        {'choices': [], 'usage': result['usage']}]
                    for item in pieces: self.wfile.write(('data: ' + json.dumps(item) + '\n\n').encode())
                    self.wfile.write(b'data: [DONE]\n\n')
                else:
                    self.send_response(200); self.send_header('content-type', 'application/json'); self.end_headers()
                    self.wfile.write(json.dumps(result).encode())

        upstream = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Upstream)
        threading.Thread(target=upstream.serve_forever, daemon=True).start()
        import protocol_bridge
        namespace = dict(vars(protocol_bridge), http=http, datetime=datetime, time=time, json=json, urllib=urllib,
            proxy_token='trial-token', lock=threading.RLock(), ready_at=[None], started=time.monotonic(),
            summary={'modelCallCount': 0}, usage={'prompt_tokens': 0, 'completion_tokens': 0},
            budget_reason=lambda: None, redact=lambda text: text.replace('upstream-secret', '[REDACTED]'),
            emit=lambda kind, event: emitted.append((kind, event)),
            llm={'model': 'test', 'url': f'http://127.0.0.1:{upstream.server_port}/v1/chat/completions',
                 'timeoutMs': 5000, 'apiKey': 'upstream-secret'})
        source = (ROOT / 'agents/run_claude.py').read_text()
        node = next(n for n in ast.walk(ast.parse(source)) if isinstance(n, ast.ClassDef) and n.name == 'Proxy')
        exec(textwrap.dedent(ast.get_source_segment(source, node)), namespace)
        gateway = http.server.ThreadingHTTPServer(('127.0.0.1', 0), namespace['Proxy'])
        threading.Thread(target=gateway.serve_forever, daemon=True).start()
        def post(body):
            req = urllib.request.Request(f'http://127.0.0.1:{gateway.server_port}/v1/messages',
                data=json.dumps(body).encode(), headers={'x-api-key': 'trial-token', 'content-type': 'application/json'})
            return urllib.request.urlopen(req, timeout=5)
        try:
            body = {'model': 'ignored', 'messages': [{'role': 'user', 'content': 'write'}],
                    'tools': [{'name': 'Write', 'input_schema': {'type': 'object'}}]}
            with post(body) as response: first = json.load(response)
            body['messages'].extend([{'role': 'assistant', 'content': first['content']},
                {'role': 'user', 'content': [{'type': 'tool_result', 'tool_use_id': 'call-write', 'content': 'ok'}]}])
            with post(body) as response: second = json.load(response)
            self.assertEqual(second['content'], [{'type': 'text', 'text': 'done'}])
            self.assertEqual(captured[-1][0]['messages'][-1]['tool_call_id'], 'call-write')
            self.assertEqual(captured[-1][1], 'Bearer upstream-secret')
            body['stream'] = True
            with post(body) as response: decoded = events(response.read())
            self.assertEqual(decoded[-1]['type'], 'message_stop')
            self.assertEqual(decoded[-2]['usage']['output_tokens'], 12)
            namespace['llm']['model'] = 'broken'
            with post(body) as response:
                raw = response.read()
            self.assertEqual(events(raw)[-1]['type'], 'error')
            self.assertNotIn(b'message_stop', raw)
            self.assertNotIn(b'HTTP/1.', raw)
            namespace['llm']['model'] = 'test'
            body['messages'] = [{'role': 'user', 'content': [{'type': 'document'}]}]
            with self.assertRaises(urllib.error.HTTPError) as error: post(body)
            self.assertEqual(error.exception.code, 502)
            error.exception.close()
            self.assertEqual(namespace['usage']['prompt_tokens'], 300)
            self.assertEqual(len([e for kind, e in emitted if kind == 'ModelResponseEvent']), 3)
            self.assertEqual(len([e for kind, e in emitted if kind == 'ModelErrorEvent']), 1)
        finally:
            gateway.shutdown(); gateway.server_close()
            upstream.shutdown(); upstream.server_close()


if __name__ == '__main__':
    unittest.main()
