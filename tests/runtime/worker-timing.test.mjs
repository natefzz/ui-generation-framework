import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('workers record paired model timing for successful, failed and interleaved requests', () => {
  // Load the real nested worker classes without starting the CLI, SDK or network.
  const result = spawnSync(
    'python3',
    [
      '-c',
      String.raw`
import ast, datetime, http.server, io, json, textwrap, threading, time, urllib.error, urllib.request
from pathlib import Path
from types import SimpleNamespace

def nested_class(path, name):
    source = Path(path).read_text()
    node = next(n for n in ast.walk(ast.parse(source)) if isinstance(n, ast.ClassDef) and n.name == name)
    return textwrap.dedent(ast.get_source_segment(source, node))

def check(events, number, terminal):
    start = next(e for kind, e in events if kind == 'ModelRequestEvent' and e['requestNumber'] == number)
    end = next(e for kind, e in events if kind == terminal and e['requestNumber'] == number)
    assert start['requestId'] == end['requestId']
    assert start['timestamp'] == start['startedAt'] == end['startedAt']
    assert end['timestamp'] == end['endedAt']
    assert datetime.datetime.fromisoformat(end['endedAt']) >= datetime.datetime.fromisoformat(start['startedAt'])
    assert end['elapsedMs'] >= 0

events = []
namespace = dict(http=http, datetime=datetime, time=time, json=json, urllib=urllib,
    emit=lambda kind, event: events.append((kind, event)), llm={'model': 'test'})
exec(nested_class('agents/run_claude.py', 'Proxy'), namespace)
proxy = namespace['Proxy'].__new__(namespace['Proxy'])
first, first_clock = proxy.start_model_request(1, {'messages': ['private'], 'system': 'private', 'stream': True})
second, second_clock = proxy.start_model_request(2, {'stream': False})
proxy.finish_model_request(second, second_clock, 'ModelResponseEvent', usage={})
proxy.finish_model_request(first, first_clock, 'ModelErrorEvent', error='disconnected')
check(events, 1, 'ModelErrorEvent')
check(events, 2, 'ModelResponseEvent')
assert 'messages' not in events[0][1]['parameters']
assert 'system' not in events[0][1]['parameters']

upstream_payloads = []
def capture_upstream(request, **kwargs):
    upstream_payloads.append(json.loads(request.data))
    raise BrokenPipeError('test ends after capturing the upstream body')

namespace.update(proxy_token='test-token', lock=threading.RLock(), ready_at=[None],
    started=time.monotonic(), summary={'modelCallCount': 0}, budget_reason=lambda: None,
    to_openai_request=lambda incoming: dict(incoming, reasoning_effort='high'),
    tool_name_aliases=lambda tools: {}, redact=lambda text: text,
    llm={'model': 'test', 'url': 'http://example.invalid/v1/chat/completions', 'timeoutMs': 300000,
         'agentStream': True, 'maxTokens': 32000, 'extraBody': {'reasoning_effort': 'medium'}, 'transportRetries': 2})
body = json.dumps({'stream': True, 'max_tokens': 100, 'output_config': {'effort': 'high'}}).encode()
proxy.path = '/v1/messages'
proxy.headers = {'x-api-key': 'test-token', 'content-length': str(len(body))}
proxy.rfile = io.BytesIO(body)
urllib.request.urlopen = capture_upstream
proxy.do_POST()
assert upstream_payloads == [{'model': 'test', 'stream': True, 'stream_options': {'include_usage': True},
                             'max_tokens': 32000, 'reasoning_effort': 'medium'}]

namespace['llm']['extraBody'] = {'output_config': {'effort': 'medium'}}
namespace['open_upstream'] = lambda body, headers: capture_upstream(
    SimpleNamespace(data=json.dumps(body).encode()))
proxy.forward_anthropic({'stream': True, 'max_tokens': 64000,
    'output_config': {'effort': 'high', 'format': {'type': 'json_schema'}}}, 2)
assert upstream_payloads[-1] == {'model': 'test', 'stream': True, 'max_tokens': 32000,
                                'output_config': {'effort': 'medium', 'format': {'type': 'json_schema'}}}

class LLM:
    def completion(self, *args, **kwargs):
        if kwargs.get('fail'): raise RuntimeError('upstream failed')
        return SimpleNamespace(raw_response=SimpleNamespace(usage=None))

class BudgetExceeded(Exception): pass

# Keep the original nonlocal scope of BudgetLLM.completion.
factory = '''def make_worker():
    budget_stop = None
    budget = {}
    summary = {'modelCallCount': 0}
    conversation = None
    config = {'model': 'test'}
    request_parameters = {'stream': True, 'max_tokens': 32000, 'reasoning_effort': 'medium'}
    events = []
    def record_payload(kind, event): events.append((kind, event))
    def redact(text): return text
'''
factory += textwrap.indent(nested_class('agents/run_openhands.py', 'BudgetLLM'), '    ')
factory += '\n    return BudgetLLM(), events\n'
namespace = dict(LLM=LLM, BudgetExceeded=BudgetExceeded, datetime=datetime, time=time)
exec(factory, namespace)
worker, events = namespace['make_worker']()
worker.completion()
try: worker.completion(fail=True)
except RuntimeError: pass
else: raise AssertionError('model error must propagate')
check(events, 1, 'ModelResponseEvent')
check(events, 2, 'ModelErrorEvent')
assert events[0][1]['requestId'] != events[2][1]['requestId']
print('Model request timing verified for both workers.')
`,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
