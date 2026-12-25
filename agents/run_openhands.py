"""OpenHands SDK worker. Read the private request from stdin; persist public events."""
import importlib.metadata
import copy
import datetime
import json
import math
import os
from pathlib import Path
import signal
import sys
import time

SDK_VERSION = "1.59.0"


def with_gemini_signatures(base_llm):
    """Preserve tool-call extensions discarded by SDK 1.59's MessageToolCall.

    One adapter is created per conversation. Keep the actual signatures by call
    ID, then restore them after SDK message serialization, before transport.
    Non-streaming is required: LiteLLM's chunk builder drops extra_content.
    """
    extensions = {}

    class GeminiSignatureLLM(base_llm):
        def _build_completion_result(self, response):
            message = response.choices[0].message
            for call in message.tool_calls or []:
                data = call.model_dump(exclude_none=True)
                extra_content = data.get('extra_content')
                if isinstance(extra_content, dict):
                    extensions[call.id] = copy.deepcopy(extra_content)
            return super()._build_completion_result(response)

        def _prepare_transport_kwargs(self, *, messages, enable_streaming, **kwargs):
            messages = copy.deepcopy(messages)
            for message in messages:
                if message.get('role') != 'assistant':
                    continue
                for call in message.get('tool_calls') or []:
                    extra_content = extensions.get(call.get('id'))
                    if extra_content is not None:
                        call['extra_content'] = copy.deepcopy(extra_content)
            return super()._prepare_transport_kwargs(
                messages=messages, enable_streaming=enable_streaming, **kwargs)

    return GeminiSignatureLLM


def load_sdk():
    if sys.version_info < (3, 12):
        raise RuntimeError("OpenHands requires Python 3.12 or later")
    for package in ("openhands-sdk", "openhands-tools"):
        actual = importlib.metadata.version(package)
        if actual != SDK_VERSION:
            raise RuntimeError(f"{package} requires {SDK_VERSION}, currently {actual}")
    from openhands.sdk import LLM, Agent, AgentContext, Conversation, Tool
    from openhands.tools.browser_use import BrowserToolSet
    from openhands.tools.file_editor import FileEditorTool
    from openhands.tools.terminal import TerminalTool
    return LLM, Agent, AgentContext, Conversation, Tool, BrowserToolSet, FileEditorTool, TerminalTool


class WorkerTimeout(Exception):
    pass


class BudgetExceeded(Exception):
    def __init__(self, reason):
        self.reason = reason
        super().__init__(reason)


def main():
    if "--check" in sys.argv:
        try:
            load_sdk()
        except Exception as error:
            print(f"OpenHands environment is unavailable: {error}\nRun bun run setup:openhands from the project root or set OPENHANDS_PYTHON.", file=sys.stderr)
            return 1
        print(f"OpenHands SDK / tools {SDK_VERSION}; Python {sys.version.split()[0]}")
        return 0

    request = json.load(sys.stdin)
    for key, value in request.get('tracing', {}).items():
        if key.startswith(('LMNR_', 'OTEL_')):
            os.environ[key] = value
    output = Path(request["outputDir"])
    output.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    secrets = [request["llm"].get("apiKey")] + [
        value for key, value in os.environ.items()
        if key.startswith("LMNR_") or key.endswith("API_KEY")
    ]

    def redact(text):
        for secret in secrets:
            if secret:
                text = text.replace(secret, "[REDACTED]")
        return text

    def save(path, value):
        path.write_text(redact(json.dumps(value, ensure_ascii=False, indent=2)), encoding="utf-8")

    summary = {"stopReason": "error", "elapsedMs": 0, "actionCount": 0, "observationCount": 0, "modelCallCount": 0, "iterationCount": 0}
    budget = request.get('budget') or {}
    budget_stop = None
    conversation = None
    ready_at = None

    def timed_out(_signal, _frame):
        summary['stopReason'] = 'timeout' if ready_at is not None else 'error'
        if ready_at is None:
            summary['sdkStatus'] = 'startup_timeout'
        raise WorkerTimeout("Agent Execution timed out")

    signal.signal(signal.SIGTERM, timed_out)
    signal.signal(signal.SIGALRM, timed_out)
    if request.get('startupTimeoutMs'):
        signal.setitimer(signal.ITIMER_REAL, request['startupTimeoutMs'] / 1000)
    with (output / "agent-events.jsonl").open("a", encoding="utf-8") as events:
        def record_payload(kind, event):
            event = dict(event)
            event.setdefault('timestamp', datetime.datetime.now(datetime.timezone.utc).isoformat())
            payload = {'eventType': kind, 'event': event}
            events.write(redact(json.dumps(payload, ensure_ascii=False)) + '\n'); events.flush()
            print('BENCH_EVENT_JSON=' + redact(json.dumps(payload, ensure_ascii=False)), flush=True)

        def on_event(event):
            kind = type(event).__name__
            if kind == "ActionEvent":
                if budget.get('maxToolCalls') and summary['actionCount'] >= budget['maxToolCalls']:
                    raise BudgetExceeded('tool_call_limit')
                summary["actionCount"] += 1
            elif kind == "ObservationEvent":
                summary["observationCount"] += 1
            elif kind == "ConversationErrorEvent":
                if getattr(event, "code", "") == "MaxIterationsReached":
                    summary["stopReason"] = "iteration_limit"
                else:
                    summary["error"] = redact(getattr(event, "detail", str(event)))
            # This includes the SDK's actual system prompt and tool schemas.
            record_payload(kind, event.model_dump(mode='json'))
            if kind in ("ActionEvent", "ObservationEvent", "ConversationErrorEvent"):
                print(redact(f"{kind}: {getattr(event, 'tool_name', '')}"), flush=True)

        try:
            LLM, Agent, AgentContext, Conversation, Tool, BrowserToolSet, FileEditorTool, TerminalTool = load_sdk()
            config = request["llm"]
            gemini = config.get('protocol') == 'openai' and config['model'].split('/')[-1].startswith('gemini-')
            if gemini:
                LLM = with_gemini_signatures(LLM)
            llm_options = {
                "model": config["model"], "base_url": config["baseUrl"],
                "api_key": config.get("apiKey") or "not-needed", "usage_id": "agent",
                "timeout": math.ceil(config["timeoutMs"] / 1000), "num_retries": config.get('transportRetries', 0),
                "native_tool_calling": True, "api_mode": "chat",
            }
            if config.get("temperature") is not None:
                llm_options["temperature"] = config["temperature"]
            if config.get("maxTokens") is not None:
                llm_options["max_output_tokens"] = config["maxTokens"]
            if config.get('extraBody'):
                llm_options['litellm_extra_body'] = config['extraBody']
            # Anthropic gateways drop connections that send nothing for ~5 minutes. Stream so
            # bytes keep flowing during long generations (the SDK only streams with a token callback).
            streaming = config.get('agentStream', config.get('protocol') == 'anthropic')
            if gemini:
                streaming = False
            if streaming:
                llm_options['stream'] = True
                llm_options['stream_idle_timeout'] = llm_options['timeout']
            request_parameters = {'stream': streaming}
            if 'max_output_tokens' in llm_options:
                request_parameters['max_tokens'] = llm_options['max_output_tokens']
            extra_body = config.get('extraBody') or {}
            effort = extra_body.get('reasoning_effort') or (extra_body.get('output_config') or {}).get('effort')
            if effort is not None:
                request_parameters['reasoning_effort'] = effort
            # Check rollout limits before every model request. Token limits are
            # observed at response boundaries; one response can cross a limit.
            class BudgetLLM(LLM):
                def completion(self, *args, **kwargs):
                    nonlocal budget_stop
                    reason = None
                    if budget.get('maxModelCalls') and summary['modelCallCount'] >= budget['maxModelCalls']:
                        reason = 'model_call_limit'
                    if conversation is not None:
                        metrics = conversation.conversation_stats.get_combined_metrics().model_dump(mode='json')
                        usage = metrics.get('accumulated_token_usage') or {}
                        if (budget.get('maxInputTokens') and usage.get('prompt_tokens', 0) >= budget['maxInputTokens']) or (budget.get('maxOutputTokens') and usage.get('completion_tokens', 0) >= budget['maxOutputTokens']):
                            reason = 'token_limit'
                    if reason:
                        budget_stop = reason
                        raise BudgetExceeded(reason)
                    summary['modelCallCount'] += 1
                    request_number = summary['modelCallCount']
                    timing = {'requestId': f'model-request-{request_number}', 'requestNumber': request_number,
                              'startedAt': datetime.datetime.now(datetime.timezone.utc).isoformat()}
                    call_started = time.monotonic()
                    record_payload('ModelRequestEvent', {**timing, 'timestamp': timing['startedAt'],
                        'model': config['model'], 'parameters': request_parameters})
                    try:
                        response = super().completion(*args, **kwargs)
                        ended_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
                        elapsed_ms = int((time.monotonic() - call_started) * 1000)
                        counts = getattr(response.raw_response, 'usage', None)
                        record_payload('ModelResponseEvent', {**timing, 'timestamp': ended_at, 'endedAt': ended_at, 'elapsedMs': elapsed_ms,
                            'usage': counts.model_dump(mode='json') if hasattr(counts, 'model_dump') else None})
                        return response
                    except Exception as error:
                        ended_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
                        record_payload('ModelErrorEvent', {**timing, 'timestamp': ended_at, 'endedAt': ended_at,
                            'elapsedMs': int((time.monotonic() - call_started) * 1000), 'error': redact(str(error))})
                        raise
            class CountedAgent(Agent):
                @property
                def prompt_dir(self):
                    # The SDK locates its built-in prompt by the agent class's
                    # module. Keep the original registry-backed prompt.
                    return str(Path(sys.modules[Agent.__module__].__file__).parent / 'prompts')

                def step(self, conversation, on_event, on_token=None):
                    # The SDK's iteration cap counts calls to agent.step().
                    # Include an active step if the run stops mid-request.
                    summary['iterationCount'] += 1
                    record_payload('AgentIterationEvent', {'iterationNumber': summary['iterationCount']})
                    return super().step(conversation, on_event, on_token)

            agent = CountedAgent(
                llm=BudgetLLM(**llm_options),
                tools=[
                    Tool(name=TerminalTool.name),
                    Tool(name=FileEditorTool.name),
                    Tool(name=BrowserToolSet.name, params={'headless': True, 'chromium_sandbox': False}),
                ],
                agent_context=AgentContext(
                    system_message_suffix=request["instructions"],
                    load_user_skills=False, load_public_skills=False,
                ),
            )
            summary['appliedParameters'] = {
                'model': config['model'], 'temperature': getattr(agent.llm, 'temperature', config.get('temperature')) if hasattr(agent, 'llm') else config.get('temperature'),
                'maxOutputTokens': config.get('maxTokens'), 'timeoutMs': config['timeoutMs'],
                'transportRetries': config.get('transportRetries', 0), 'extraBody': config.get('extraBody') or {},
                'protocol': config.get('protocol'), 'stream': streaming, 'reasoning_effort': effort,
            }
            summary.update(sdkVersion=SDK_VERSION, toolsVersion=SDK_VERSION,
                           sdkModel=config["model"],
                           tools=[TerminalTool.name, FileEditorTool.name, BrowserToolSet.name])
            conversation = Conversation(
                agent=agent, workspace=request["workspace"],
                callbacks=[on_event], visualizer=None,
                persistence_dir=str(output / "agent-state"), delete_on_close=False,
                max_iteration_per_run=request["maxIterations"],
                **({'token_callbacks': [lambda _chunk: None]} if streaming else {}),
            )
            summary["conversationId"] = str(conversation.id)
            ready_at = time.monotonic()
            summary['startupMs'] = int((ready_at - started) * 1000)
            record_payload('WorkerReadyEvent', {'startupMs': summary['startupMs']})
            if budget.get('timeoutMs'):
                signal.signal(signal.SIGALRM, timed_out)
                signal.setitimer(signal.ITIMER_REAL, budget['timeoutMs'] / 1000)
            conversation.send_message(request["task"])
            conversation.run()
            status = conversation.state.execution_status.value
            summary["sdkStatus"] = status
            if summary['stopReason'] == 'timeout':
                pass
            elif budget_stop:
                summary['stopReason'] = budget_stop
            elif status == "finished":
                summary["stopReason"] = "finished"
            elif summary["stopReason"] != "iteration_limit":
                summary.setdefault("error", f"OpenHands stopped in {status} state")
        except WorkerTimeout as error:
            summary.update(stopReason='timeout' if ready_at is not None else 'error', error=str(error))
        except BudgetExceeded as error:
            summary.update(stopReason=error.reason)
        except Exception as error:
            detail = str(error)
            if summary.get('sdkStatus') == 'startup_timeout' or summary['stopReason'] == 'timeout':
                pass
            elif budget_stop:
                summary['stopReason'] = budget_stop
            elif summary["stopReason"] == "iteration_limit" or "maximum iterations" in detail.lower():
                summary["stopReason"] = "iteration_limit"
            else:
                summary["error"] = redact(f"{type(error).__name__}: {detail}")
                print(redact(f"OpenHands execution failed: {type(error).__name__}: {detail}"), file=sys.stderr)
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
            if conversation is not None:
                if summary.get('sdkStatus') != 'startup_timeout':
                    summary["sdkStatus"] = conversation.state.execution_status.value
                try:
                    metrics = conversation.conversation_stats.get_combined_metrics()
                    summary["metrics"] = metrics.model_dump(mode="json")
                except Exception as error:
                    summary["metricsError"] = redact(str(error))
                try:
                    conversation.close()
                except Exception as error:
                    summary["cleanupError"] = redact(str(error))
            summary["elapsedMs"] = int((time.monotonic() - started) * 1000)
            if ready_at is not None:
                summary['rolloutMs'] = int((time.monotonic() - ready_at) * 1000)
            save(output / "agent-summary.json", summary)
    return 0 if summary["stopReason"] in ("finished", "iteration_limit", "tool_call_limit", "model_call_limit", "token_limit") else 1


if __name__ == "__main__":
    raise SystemExit(main())
