"""Regression for SDK 1.59 tool-call serialization losing Gemini extensions."""
import copy
from pathlib import Path
import runpy
from types import SimpleNamespace

adapt = runpy.run_path(str(Path(__file__).parents[2] / 'agents/run_openhands.py'))['with_gemini_signatures']


class Call:
    def __init__(self, call_id, signature=None):
        self.id = call_id
        self.data = {'id': call_id, 'type': 'function',
                     'function': {'name': 'file_editor', 'arguments': '{}'}}
        if signature:
            self.data['extra_content'] = {'google': {'thought_signature': signature}}

    def model_dump(self, **kwargs):
        return self.data


class SDK:
    def _build_completion_result(self, response):
        # SDK MessageToolCall retains only these standard fields.
        return {'role': 'assistant', 'tool_calls': [
            {key: copy.deepcopy(call.data[key]) for key in ('id', 'type', 'function')}
            for call in response.choices[0].message.tool_calls]}

    def _prepare_transport_kwargs(self, **kwargs):
        return kwargs


def response(*calls):
    return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(tool_calls=list(calls)))])


llm = adapt(SDK)()
first = Call('step-1', 'signature-A')
parallel = Call('parallel-1')
messages = [llm._build_completion_result(response(first, parallel)),
            {'role': 'tool', 'tool_call_id': first.id, 'content': 'done'}]
# Same tool name in a second step must retain its own signature.
second = Call('step-2', 'signature-B')
messages.append(llm._build_completion_result(response(second)))
before = copy.deepcopy(messages)
params = llm._prepare_transport_kwargs(messages=messages, enable_streaming=False)
assert params['messages'][0]['tool_calls'][0] == first.data
assert params['messages'][0]['tool_calls'][1] == parallel.data
assert params['messages'][2]['tool_calls'][0] == second.data
assert messages == before, 'Request preparation must not mutate SDK history'
assert params['messages'][1] == before[1], 'Tool results must not change'

isolated = adapt(SDK)()._prepare_transport_kwargs(messages=messages, enable_streaming=False)
assert isolated['messages'] == before, 'Signatures must not leak between conversations'
assert llm._build_completion_result(response()) == {'role': 'assistant', 'tool_calls': []}
print('PASS: sequential/parallel calls, exact signatures, immutable history, conversation isolation')
