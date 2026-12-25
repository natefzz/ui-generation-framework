"""Project-owned Anthropic Messages / OpenAI Chat Completions adapter.

Standard-library only. This is a protocol subset for the benchmark's Claude Code
worker, not a general Anthropic API implementation. Tool schemas are preserved;
unknown content blocks fail explicitly rather than silently changing a prompt.
Streaming text is forwarded immediately; parallel tool arguments are assembled
until the upstream finish marker so interleaved calls keep independent buffers.
"""
from copy import deepcopy
import hashlib
import json
import uuid


def wire_tool_name(name):
    if not isinstance(name, str) or not name:
        raise ValueError('A tool must have a nonempty name')
    return name if len(name) <= 64 else name[:47] + '_' + hashlib.sha256(name.encode()).hexdigest()[:16]


def tool_name_aliases(tools):
    aliases = {}
    for tool in tools or []:
        name = tool['name']
        short = wire_tool_name(name)
        if short in aliases and aliases[short] != name:
            raise ValueError('Tool names collide after normalization')
        aliases[short] = name
    return aliases


def _parts(content):
    if isinstance(content, str):
        return [{'type': 'text', 'text': content}]
    if not isinstance(content, list):
        raise ValueError('Expected text or an array of content blocks')
    return content


def _image(block):
    source = block['source']
    if source['type'] == 'base64':
        return {'type': 'image_url', 'image_url': {'url': f"data:{source['media_type']};base64,{source['data']}"}}
    if source['type'] == 'url':
        return {'type': 'image_url', 'image_url': {'url': source['url']}}
    raise ValueError('Unsupported image source')


def _content(parts):
    if all(part['type'] == 'text' for part in parts):
        return '\n'.join(part['text'] for part in parts)
    return list(parts)


def to_openai_request(request):
    """Convert a Messages request without mutating it or rewriting tool schemas."""
    tools = request.get('tools') or []
    tool_name_aliases(tools)  # Detect aliases colliding with an existing name.
    translated = {'system', 'messages', 'tools', 'tool_choice', 'stop_sequences',
                  'thinking', 'metadata', 'output_config'}
    body = {key: deepcopy(value) for key, value in request.items() if key not in translated}
    messages = []
    systems = []
    if request.get('system'):
        for part in _parts(request['system']):
            if part['type'] != 'text':
                raise ValueError('Only text system blocks are supported')
            systems.append(part['text'])
    for message in request.get('messages', []):
        role = message['role']
        if role == 'system':
            for part in _parts(message['content']):
                if part['type'] != 'text':
                    raise ValueError('Only text system blocks are supported')
                systems.append(part['text'])
            continue
        if role not in ('user', 'assistant'):
            raise ValueError(f'Unsupported message role: {role}')
        content, calls, reasoning = [], [], []

        def flush():
            if content or calls or reasoning:
                item = {'role': role, 'content': _content(content) if content else None}
                if calls:
                    item['tool_calls'] = list(calls)
                if reasoning:
                    item['reasoning_content'] = '\n'.join(reasoning)
                messages.append(item)
                content.clear(); calls.clear(); reasoning.clear()

        for part in _parts(message['content']):
            kind = part['type']
            if kind == 'text':
                content.append({'type': 'text', 'text': part['text']})
            elif kind == 'image' and role == 'user':
                content.append(_image(part))
            elif kind == 'thinking' and role == 'assistant':
                reasoning.append(part['thinking'])
            elif kind == 'redacted_thinking' and role == 'assistant':
                raise ValueError('Redacted Anthropic thinking cannot be translated')
            elif kind == 'tool_use' and role == 'assistant':
                calls.append({'id': part['id'], 'type': 'function', 'function': {
                    'name': wire_tool_name(part['name']),
                    'arguments': json.dumps(part['input'], ensure_ascii=False)}})
            elif kind == 'tool_result' and role == 'user':
                flush()
                result = []
                for value in _parts(part.get('content', '')):
                    if value['type'] == 'text':
                        result.append({'type': 'text', 'text': value['text']})
                    elif value['type'] == 'image':
                        result.append(_image(value))
                    else:
                        raise ValueError('Unsupported tool result content')
                if part.get('is_error'):
                    result.insert(0, {'type': 'text', 'text': 'Tool execution failed:'})
                messages.append({'role': 'tool', 'tool_call_id': part['tool_use_id'], 'content': _content(result)})
            else:
                raise ValueError(f'Unsupported {role} content block: {kind}')
        flush()
    body['messages'] = ([{'role': 'system', 'content': '\n'.join(systems)}] if systems else []) + messages
    if tools:
        body['tools'] = [{'type': 'function', 'function': {
            'name': wire_tool_name(tool['name']), 'description': tool.get('description', ''),
            'parameters': deepcopy(tool.get('input_schema', {'type': 'object', 'properties': {}}))}}
            for tool in tools]
        choice = request.get('tool_choice')
        if choice:
            kind = choice['type']
            if kind == 'tool':
                body['tool_choice'] = {'type': 'function', 'function': {'name': wire_tool_name(choice['name'])}}
            elif kind in ('auto', 'any', 'none'):
                body['tool_choice'] = {'any': 'required'}.get(kind, kind)
            else:
                raise ValueError('Unsupported tool choice')
            if 'disable_parallel_tool_use' in choice:
                body['parallel_tool_calls'] = not choice['disable_parallel_tool_use']
    if 'stop_sequences' in request:
        body['stop'] = deepcopy(request['stop_sequences'])
    user = (request.get('metadata') or {}).get('user_id')
    if user and 'user' not in body:
        body['user'] = user
    output = request.get('output_config') or {}
    if output.get('effort') and 'reasoning_effort' not in body:
        body['reasoning_effort'] = output['effort']
    thinking = request.get('thinking') or {}
    if thinking.get('type') in ('enabled', 'adaptive') and 'reasoning_effort' not in body:
        budget = thinking.get('budget_tokens')
        body['reasoning_effort'] = ('low' if budget <= 4096 else 'medium' if budget <= 16384 else 'high') if isinstance(budget, int) else 'medium'
    if output.get('format'):
        fmt = output['format']
        if fmt.get('type') != 'json_schema':
            raise ValueError('Unsupported structured output format')
        body['response_format'] = {'type': 'json_schema', 'json_schema': {
            'name': 'response', 'schema': deepcopy(fmt['schema']), 'strict': True}}
    return body


def _usage(raw):
    raw = raw or {}
    cached = (raw.get('prompt_tokens_details') or {}).get('cached_tokens') or 0
    total = raw.get('prompt_tokens') or 0
    cached = min(cached, total)
    return {'input_tokens': total - cached, 'output_tokens': raw.get('completion_tokens') or 0,
            'cache_read_input_tokens': cached, 'cache_creation_input_tokens': 0}


def _stop(reason, has_tools):
    if reason == 'length':
        return 'max_tokens'
    if reason == 'content_filter':
        return 'refusal'
    if has_tools or reason in ('tool_calls', 'function_call'):
        return 'tool_use'
    if reason in (None, 'stop'):
        return 'end_turn'
    raise ValueError(f'Unsupported completion finish reason: {reason}')


def _tool_input(value):
    parsed = json.loads(value or '{}')
    if not isinstance(parsed, dict):
        raise ValueError('Tool arguments must be a JSON object')
    return parsed


def from_openai_response(response, *, model, aliases=None):
    if response.get('error'):
        raise ValueError('Upstream returned an error response')
    choices = response.get('choices') or []
    if len(choices) != 1:
        raise ValueError('Expected exactly one completion choice')
    choice = choices[0]
    message = choice['message']
    blocks = []
    if message.get('reasoning_content'):
        blocks.append({'type': 'thinking', 'thinking': message['reasoning_content'], 'signature': ''})
    if message.get('content'):
        if not isinstance(message['content'], str):
            raise ValueError('Expected textual completion content')
        blocks.append({'type': 'text', 'text': message['content']})
    if message.get('refusal'):
        blocks.append({'type': 'text', 'text': message['refusal']})
    calls = message.get('tool_calls') or []
    for call in calls:
        fn = call['function']
        blocks.append({'type': 'tool_use', 'id': call['id'], 'name': (aliases or {}).get(fn['name'], fn['name']),
                       'input': _tool_input(fn['arguments'])})
    return {'id': 'msg_' + uuid.uuid4().hex, 'type': 'message', 'role': 'assistant', 'model': model,
            'content': blocks, 'stop_reason': _stop(choice.get('finish_reason'), bool(calls)),
            'stop_sequence': None, 'usage': _usage(response.get('usage'))}


def _event(kind, **fields):
    return (f'event: {kind}\ndata: ' + json.dumps({'type': kind, **fields}, ensure_ascii=False) + '\n\n').encode()


class AnthropicStream:
    """Translate one Chat Completions SSE stream; each instance is request-local."""
    def __init__(self, *, model, aliases=None):
        self.model = model
        self.aliases = aliases or {}
        self.input_tokens = self.output_tokens = 0
        self.usage = _usage(None)
        self.calls = {}
        self.next_index = 0
        self.current = None
        self.reason = None
        self.started = self.finished = False
        self.saw_finish = False

    def start(self):
        if self.started:
            raise ValueError('Stream already started')
        self.started = True
        return _event('message_start', message={'id': 'msg_' + uuid.uuid4().hex,
            'type': 'message', 'role': 'assistant', 'model': self.model, 'content': [],
            'stop_reason': None, 'stop_sequence': None, 'usage': dict(self.usage)})

    def _close_block(self):
        if self.current is None:
            return []
        index, _ = self.current
        self.current = None
        return [_event('content_block_stop', index=index)]

    def _text(self, kind, value):
        if not value:
            return []
        events = []
        if self.current is None or self.current[1] != kind:
            events.extend(self._close_block())
            index = self.next_index
            self.next_index += 1
            self.current = (index, kind)
            block = {'type': 'text', 'text': ''} if kind == 'text' else {'type': 'thinking', 'thinking': '', 'signature': ''}
            events.append(_event('content_block_start', index=index, content_block=block))
        index, _ = self.current
        delta = {'type': 'text_delta', 'text': value} if kind == 'text' else {'type': 'thinking_delta', 'thinking': value}
        events.append(_event('content_block_delta', index=index, delta=delta))
        return events

    def feed(self, chunk):
        if not self.started or self.finished:
            raise ValueError('Stream is not active')
        if chunk.get('error'):
            raise ValueError('Upstream returned a stream error')
        if chunk.get('usage'):
            self.usage = _usage(chunk['usage'])
            self.input_tokens = self.usage['input_tokens']
            self.output_tokens = self.usage['output_tokens']
        events = []
        for choice in chunk.get('choices', []):
            if choice.get('index', 0) != 0:
                raise ValueError('Multiple completion choices are unsupported')
            delta = choice.get('delta') or {}
            events.extend(self._text('thinking', delta.get('reasoning_content')))
            events.extend(self._text('text', delta.get('content')))
            events.extend(self._text('text', delta.get('refusal')))
            for call in delta.get('tool_calls') or []:
                index = call['index']
                state = self.calls.setdefault(index, {'id': '', 'name': '', 'arguments': ''})
                fn = call.get('function') or {}
                state['id'] += call.get('id') or ''
                state['name'] += fn.get('name') or ''
                state['arguments'] += fn.get('arguments') or ''
            if choice.get('finish_reason') is not None:
                self.reason = choice['finish_reason']
                self.saw_finish = True
        return events

    def finish(self):
        if not self.started or self.finished:
            raise ValueError('Stream is not active')
        # A broken connection must not masquerade as a successful end_turn.
        if not self.saw_finish:
            raise ValueError('Upstream stream ended without a finish reason')
        prepared = []
        for index in sorted(self.calls):
            call = self.calls[index]
            if not call['id'] or not call['name']:
                raise ValueError('Incomplete streamed tool call')
            _tool_input(call['arguments'])
            prepared.append(call)
        reason = _stop(self.reason, bool(prepared))
        events = self._close_block()
        for call in prepared:
            index = self.next_index
            self.next_index += 1
            events.extend([
                _event('content_block_start', index=index, content_block={'type': 'tool_use',
                    'id': call['id'], 'name': self.aliases.get(call['name'], call['name']), 'input': {}}),
                _event('content_block_delta', index=index, delta={'type': 'input_json_delta',
                    'partial_json': call['arguments'] or '{}'}),
                _event('content_block_stop', index=index)])
        events.append(_event('message_delta', delta={'stop_reason': reason, 'stop_sequence': None}, usage=dict(self.usage)))
        events.append(_event('message_stop'))
        self.finished = True
        return events


def iter_openai_sse(lines):
    """Read SSE records, including CRLF and multi-line data; fail on truncation."""
    data = []
    for line in lines:
        if isinstance(line, bytes):
            line = line.decode('utf-8')
        line = line.rstrip('\r\n')
        if not line:
            if data:
                payload = '\n'.join(data)
                data.clear()
                if payload == '[DONE]':
                    return
                yield json.loads(payload)
        elif line.startswith('data:'):
            value = line[5:]
            data.append(value[1:] if value.startswith(' ') else value)
    if data:
        raise ValueError('Unterminated upstream SSE event')
