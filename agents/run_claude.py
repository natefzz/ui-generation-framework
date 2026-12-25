"""Pinned Claude Code CLI, with an in-container Anthropic→OpenAI protocol gateway.

Protocol conversion is implemented by this project in protocol_bridge.py.
Credentials stay in this process's memory.
"""
import datetime
import http.server
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

from protocol_bridge import to_openai_request, from_openai_response, tool_name_aliases, AnthropicStream, iter_openai_sse

VERSION = '2.1.187'


def main():
    request = json.load(sys.stdin)
    output = Path(request['outputDir']); output.mkdir(parents=True, exist_ok=True)
    llm = request['llm']; budget = request.get('budget') or {}
    proxy_token = secrets.token_urlsafe(32)
    private_keys = [value for value in (llm.get('apiKey'), proxy_token) if value]
    started = time.monotonic()
    lock = threading.RLock()
    summary = {'stopReason': 'error', 'sdkVersion': VERSION, 'toolsVersion': VERSION, 'sdkModel': llm['model'],
        'tools': ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep'], 'modelCallCount': 0, 'iterationCount': 0,
        'actionCount': 0, 'observationCount': 0, 'elapsedMs': 0}
    usage = {'prompt_tokens': 0, 'completion_tokens': 0, 'total_tokens': 0}
    ready_at = [None]
    events = (output / 'agent-events.jsonl').open('a')
    def redact(text):
        for key in private_keys:
            text = text.replace(key, '[REDACTED]')
        return text
    def emit(kind, event):
        event.setdefault('timestamp', datetime.datetime.now(datetime.timezone.utc).isoformat())
        record = redact(json.dumps({'eventType': kind, 'event': event}, ensure_ascii=False))
        with lock:
            events.write(record + '\n'); events.flush()
            sys.stdout.write('BENCH_EVENT_JSON=' + record + '\n'); sys.stdout.flush()
    def budget_reason():
        if budget.get('maxModelCalls') and summary['modelCallCount'] >= budget['maxModelCalls']:
            return 'model_call_limit'
        if (budget.get('maxInputTokens') and usage['prompt_tokens'] >= budget['maxInputTokens']) or (budget.get('maxOutputTokens') and usage['completion_tokens'] >= budget['maxOutputTokens']):
            return 'token_limit'
        return None

    def open_upstream(body, headers):
        for attempt in range(llm.get('transportRetries', 0) + 1):
            try:
                return urllib.request.urlopen(urllib.request.Request(llm['url'], data=json.dumps(body).encode(), headers=headers), timeout=llm['timeoutMs'] / 1000)
            except urllib.error.HTTPError as error:
                if attempt >= llm.get('transportRetries', 0) or (error.code != 429 and error.code < 500): raise
                emit('TransportRetryEvent', {'httpStatus': error.code, 'attempt': attempt + 1})
                time.sleep(min(2 ** attempt, 8))
    def anthropic_counts(raw):
        cache_read = raw.get('cache_read_input_tokens') or 0
        cache_write = raw.get('cache_creation_input_tokens') or 0
        return {'prompt_tokens': (raw.get('input_tokens') or 0) + cache_read + cache_write, 'completion_tokens': raw.get('output_tokens') or 0,
            'cache_read_input_tokens': cache_read, 'cache_creation_input_tokens': cache_write}

    class Proxy(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass
        def start_model_request(self, request_number, body):
            timing = {'requestId': f'model-request-{request_number}', 'requestNumber': request_number,
                      'startedAt': datetime.datetime.now(datetime.timezone.utc).isoformat()}
            call_started = time.monotonic()
            emit('ModelRequestEvent', {**timing, 'timestamp': timing['startedAt'], 'model': llm['model'],
                'parameters': {key: value for key, value in body.items() if key not in ('messages', 'tools', 'system')}})
            return timing, call_started
        def finish_model_request(self, timing, call_started, kind, **fields):
            ended_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
            emit(kind, {**timing, 'timestamp': ended_at, 'endedAt': ended_at,
                'elapsedMs': int((time.monotonic() - call_started) * 1000), **fields})
        def forward_anthropic(self, incoming, request_number):
            # Preserve Claude Code's cache breakpoints and structured output settings.
            extra_body = llm.get('extraBody') or {}
            body = {**incoming, **extra_body, 'model': llm['model']}
            if 'output_config' in extra_body:
                body['output_config'] = {**(incoming.get('output_config') or {}), **extra_body['output_config']}
            if llm.get('maxTokens') is not None:
                body['max_tokens'] = llm['maxTokens']
            streaming = bool(body.get('stream'))
            emit('SystemPromptEvent', {'system_prompt': incoming.get('system'), 'tools': incoming.get('tools'), 'model': llm['model'], 'requestNumber': request_number})
            timing, call_started = self.start_model_request(request_number, body)
            headers = {'content-type': 'application/json', 'anthropic-version': self.headers.get('anthropic-version') or '2023-06-01'}
            if self.headers.get('anthropic-beta'): headers['anthropic-beta'] = self.headers['anthropic-beta']
            if llm.get('apiKey'):
                headers['x-api-key'] = llm['apiKey']; headers['authorization'] = 'Bearer ' + llm['apiKey']
            try:
                raw = {}
                with open_upstream(body, headers) as upstream:
                    if streaming:
                        self.send_response(200); self.send_header('content-type', 'text/event-stream'); self.end_headers()
                        for line in upstream:
                            self.wfile.write(line); self.wfile.flush()
                            if not line.startswith(b'data: '): continue
                            try: data = json.loads(line[6:])
                            except ValueError: continue
                            if data.get('type') == 'message_start': raw.update((data.get('message') or {}).get('usage') or {})
                            elif data.get('type') == 'message_delta': raw.update(data.get('usage') or {})
                    else:
                        payload = json.load(upstream); raw = payload.get('usage') or {}
                        self.reply(200, payload)
                counts = anthropic_counts(raw)
                with lock:
                    for key in ('prompt_tokens', 'completion_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'):
                        usage[key] = usage.get(key, 0) + counts[key]
                    usage['total_tokens'] = usage['prompt_tokens'] + usage['completion_tokens']
                self.finish_model_request(timing, call_started, 'ModelResponseEvent', usage=counts)
            except (BrokenPipeError, ConnectionResetError) as error:
                self.finish_model_request(timing, call_started, 'ModelErrorEvent', error=redact(str(error)))
            except urllib.error.HTTPError as error:
                detail = redact(error.read().decode('utf-8', 'replace')[:2000])
                self.finish_model_request(timing, call_started, 'ModelErrorEvent', error=f'HTTP {error.code}: {detail}')
                emit('ConversationErrorEvent', {'detail': f'HTTP {error.code}: {detail}'})
                self.reply(error.code, {'type': 'error', 'error': {'type': 'api_error', 'message': detail}})
            except Exception as error:
                self.finish_model_request(timing, call_started, 'ModelErrorEvent', error=redact(str(error)))
                emit('ConversationErrorEvent', {'detail': redact(str(error))})
                self.reply(502, {'error': {'type': 'api_error', 'message': 'Benchmark upstream request failed'}})
        def reply(self, code, data):
            encoded = json.dumps(data).encode()
            self.send_response(code); self.send_header('content-type', 'application/json'); self.send_header('content-length', str(len(encoded))); self.end_headers(); self.wfile.write(encoded)
        def do_POST(self):
            if self.headers.get('x-api-key') != proxy_token and self.headers.get('authorization') != 'Bearer ' + proxy_token:
                self.reply(403, {'error': {'type': 'authentication_error', 'message': 'Invalid trial credential'}}); return
            if self.path.split('?')[0] != '/v1/messages':
                self.reply(501, {'error': {'type': 'invalid_request_error', 'message': 'Endpoint not supported by benchmark gateway'}}); return
            incoming = json.loads(self.rfile.read(int(self.headers.get('content-length', '0'))))
            # Claude Code expects the response format requested by the CLI.
            # Reject a conflicting preset instead of sending a mismatched response.
            configured_stream = llm.get('agentStream')
            if configured_stream is not None and bool(incoming.get('stream')) != configured_stream:
                detail = 'Claude Code request stream mode differs from the benchmark model configuration.'
                emit('ConversationErrorEvent', {'detail': detail})
                self.reply(400, {'type': 'error', 'error': {'type': 'invalid_request_error', 'message': detail}}); return
            with lock:
                if ready_at[0] is None:
                    ready_at[0] = time.monotonic()
                    summary['startupMs'] = int((ready_at[0] - started) * 1000)
                    emit('WorkerReadyEvent', {'startupMs': summary['startupMs']})
                reason = budget_reason()
                if reason:
                    summary['stopReason'] = reason
                    self.reply(400, {'error': {'type': 'invalid_request_error', 'message': 'Benchmark budget exhausted'}}); return
                summary['modelCallCount'] += 1
                request_number = summary['modelCallCount']
            if llm.get('protocol') == 'anthropic':
                self.forward_anthropic(incoming, request_number); return
            streaming_started = False
            timing = None
            try:
                body = to_openai_request(incoming)
                body.update(llm.get('extraBody') or {})
                if 'reasoning_effort' in (llm.get('extraBody') or {}):
                    body.pop('output_config', None)
                body['model'] = llm['model']
                if llm.get('temperature') is not None: body['temperature'] = llm['temperature']
                if llm.get('maxTokens') is not None: body['max_tokens'] = llm['maxTokens']
                streaming = bool(incoming.get('stream'))
                body['stream'] = streaming
                if streaming: body['stream_options'] = {'include_usage': True}
                mapping = tool_name_aliases(incoming.get('tools'))
                emit('SystemPromptEvent', {'system_prompt': incoming.get('system'), 'tools': incoming.get('tools'), 'model': llm['model'], 'requestNumber': request_number})
                timing, call_started = self.start_model_request(request_number, body)
                headers = {'content-type': 'application/json'}
                if llm.get('apiKey'): headers['authorization'] = 'Bearer ' + llm['apiKey']
                upstream = None
                for attempt in range(llm.get('transportRetries', 0) + 1):
                    try:
                        upstream = urllib.request.urlopen(urllib.request.Request(llm['url'], data=json.dumps(body).encode(), headers=headers), timeout=llm['timeoutMs'] / 1000)
                        break
                    except urllib.error.HTTPError as error:
                        if attempt >= llm.get('transportRetries', 0) or (error.code != 429 and error.code < 500): raise
                        emit('TransportRetryEvent', {'httpStatus': error.code, 'attempt': attempt + 1})
                        time.sleep(min(2 ** attempt, 8))
                with upstream:
                    if streaming:
                        converter = AnthropicStream(model=llm['model'], aliases=mapping)
                        self.send_response(200); self.send_header('content-type', 'text/event-stream'); self.end_headers()
                        streaming_started = True
                        self.wfile.write(converter.start()); self.wfile.flush()
                        for chunk in iter_openai_sse(upstream):
                            for event in converter.feed(chunk):
                                self.wfile.write(event)
                            self.wfile.flush()
                        for event in converter.finish(): self.wfile.write(event)
                        self.wfile.flush()
                        counts = {'prompt_tokens': converter.input_tokens + converter.usage.get('cache_read_input_tokens', 0) + converter.usage.get('cache_creation_input_tokens', 0), 'completion_tokens': converter.output_tokens}
                    else:
                        payload = json.load(upstream)
                        counts = payload.get('usage') or {}
                        self.reply(200, from_openai_response(payload, model=llm['model'], aliases=mapping))
                with lock:
                    usage['prompt_tokens'] += counts.get('prompt_tokens', 0)
                    usage['completion_tokens'] += counts.get('completion_tokens', 0)
                    usage['total_tokens'] = usage['prompt_tokens'] + usage['completion_tokens']
                self.finish_model_request(timing, call_started, 'ModelResponseEvent', usage=counts)
            except (BrokenPipeError, ConnectionResetError) as error:
                if timing is not None:
                    self.finish_model_request(timing, call_started, 'ModelErrorEvent', error=redact(str(error)))
            except Exception as error:
                if timing is not None:
                    self.finish_model_request(timing, call_started, 'ModelErrorEvent', error=redact(str(error)))
                emit('ConversationErrorEvent', {'detail': redact(str(error))})
                payload = {'type': 'error', 'error': {'type': 'api_error', 'message': 'Benchmark upstream request failed'}}
                if streaming_started:
                    self.wfile.write(('event: error\ndata: ' + json.dumps(payload) + '\n\n').encode())
                    self.wfile.flush()
                    self.close_connection = True
                else:
                    self.reply(502, payload)

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Proxy)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    config = Path('/tmp/benchmark-claude-config'); config.mkdir(exist_ok=True)
    budget_file = config / 'budget.json'
    budget_file.write_text(json.dumps({'limit': budget.get('maxToolCalls'), 'count': 0}))
    settings = {'skipDangerousModePermissionPrompt': True, 'hasCompletedOnboarding': True,
        'permissions': {'defaultMode': 'bypassPermissions', 'deny': ['WebSearch', 'AskUserQuestion', 'Agent', 'Task']},
        'hooks': {'PreToolUse': [{'matcher': '.*', 'hooks': [{'type': 'command', 'command': 'python /opt/bench/agents/claude_hook.py'}]}]}}
    (config / 'settings.json').write_text(json.dumps(settings))
    env = {key: value for key, value in os.environ.items() if key in ('PATH', 'HOME', 'PLAYWRIGHT_BROWSERS_PATH', 'LANG')}
    env.update({'ANTHROPIC_API_KEY': proxy_token, 'ANTHROPIC_BASE_URL': f'http://127.0.0.1:{server.server_port}',
        'ANTHROPIC_MODEL': llm['model'], 'ANTHROPIC_DEFAULT_SONNET_MODEL': llm['model'], 'ANTHROPIC_DEFAULT_OPUS_MODEL': llm['model'],
        'ANTHROPIC_DEFAULT_HAIKU_MODEL': llm['model'], 'CLAUDE_CODE_SUBAGENT_MODEL': llm['model'], 'CLAUDE_CONFIG_DIR': str(config),
        'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC': '1', 'BENCH_CLAUDE_BUDGET_FILE': str(budget_file)})
    if llm.get('maxTokens'): env['CLAUDE_CODE_MAX_OUTPUT_TOKENS'] = str(llm['maxTokens'])
    args = ['claude', '--verbose', '--print', '--output-format', 'stream-json', '--permission-mode', 'bypassPermissions',
        '--settings', str(config / 'settings.json'), '--tools', 'Bash,Read,Write,Edit,Glob,Grep',
        '--model', llm['model'], '--max-turns', str(request['maxIterations']), '--append-system-prompt', request['instructions']]
    process = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, cwd=request['workspace'], env=env)
    process.stdin.write(request['task']); process.stdin.close()
    def monitor():
        while process.poll() is None:
            try:
                state = json.loads(budget_file.read_text())
                if state.get('stopReason'): summary['stopReason'] = state['stopReason']
            except (OSError, ValueError): pass
            if summary['stopReason'] in ('tool_call_limit', 'model_call_limit', 'token_limit'):
                process.terminate(); return
            if ready_at[0] is not None and budget.get('timeoutMs') and (time.monotonic() - ready_at[0]) * 1000 >= budget['timeoutMs']:
                summary['stopReason'] = 'timeout'; process.terminate(); return
            if ready_at[0] is None and (time.monotonic() - started) * 1000 >= request.get('startupTimeoutMs', 120000):
                summary['sdkStatus'] = 'startup_timeout'; process.terminate(); return
            time.sleep(0.1)
    threading.Thread(target=monitor, daemon=True).start()
    tool_names = {}; seen = set(); turn_ids = set(); final = None
    try:
        for line in process.stdout:
            print(redact(line), end='', flush=True)
            try: event = json.loads(line)
            except ValueError: continue
            emit('ClaudeRawEvent', event)
            if event.get('session_id'): summary['conversationId'] = event['session_id']
            if event.get('type') == 'assistant':
                message = event.get('message') or {}
                turn_id = message.get('id') or f'event-{len(turn_ids) + 1}'
                if turn_id not in turn_ids:
                    turn_ids.add(turn_id)
                    summary['iterationCount'] = len(turn_ids)
                    emit('AgentIterationEvent', {'iterationNumber': summary['iterationCount']})
                for block in message.get('content') or []:
                    if block.get('type') != 'tool_use' or block['id'] in seen: continue
                    seen.add(block['id']); summary['actionCount'] += 1; tool_names[block['id']] = block['name']
                    tool_input = block.get('input') or {}; tool_name = block['name']
                    action = tool_input
                    if tool_name == 'Bash': tool_name = 'terminal'
                    elif tool_name in ('Write', 'Edit'):
                        tool_name = 'file_editor'; action = {'path': tool_input.get('file_path'), 'file_text': tool_input.get('content'), 'old_str': tool_input.get('old_string'), 'new_str': tool_input.get('new_string')}
                    emit('ActionEvent', {'tool_name': tool_name, 'tool_call_id': block['id'], 'llm_response_id': message.get('id'), 'action': action})
            if event.get('type') == 'user':
                for block in (event.get('message') or {}).get('content') or []:
                    if not isinstance(block, dict) or block.get('type') != 'tool_result': continue
                    summary['observationCount'] += 1
                    emit('ObservationEvent', {'tool_name': tool_names.get(block['tool_use_id']), 'tool_call_id': block['tool_use_id'],
                        'observation': {'output': block.get('content'), 'is_error': block.get('is_error', False)}})
            if event.get('type') == 'result': final = event
        process.wait()
        if final and isinstance(final.get('num_turns'), int) and final['num_turns'] >= 0:
            summary['iterationCount'] = final['num_turns']
        if summary['stopReason'] not in ('tool_call_limit', 'model_call_limit', 'token_limit', 'timeout'):
            summary['stopReason'] = 'finished' if final and not final.get('is_error') else 'iteration_limit' if final and 'max_turns' in final.get('subtype', '') else 'error'
        if final and final.get('is_error'): summary['error'] = str(final.get('errors') or final.get('result') or final.get('subtype'))
        summary['metrics'] = {'accumulated_token_usage': usage}
        summary['appliedParameters'] = {key: value for key, value in llm.items() if key != 'apiKey'}
        if llm.get('agentStream') is not None:
            summary['appliedParameters']['stream'] = llm['agentStream']
        extra_body = llm.get('extraBody') or {}
        effort = extra_body.get('reasoning_effort') or (extra_body.get('output_config') or {}).get('effort')
        if effort is not None:
            summary['appliedParameters']['reasoning_effort'] = effort
    finally:
        if process.poll() is None: process.kill(); process.wait()
        server.shutdown(); server.server_close()
        summary['elapsedMs'] = int((time.monotonic() - started) * 1000)
        if ready_at[0] is not None:
            summary['rolloutMs'] = int((time.monotonic() - ready_at[0]) * 1000)
        (output / 'agent-summary.json').write_text(redact(json.dumps(summary, ensure_ascii=False, indent=2)))
        events.close()
    return 0 if summary['stopReason'] != 'error' else 1


if __name__ == '__main__':
    sys.exit(main())
