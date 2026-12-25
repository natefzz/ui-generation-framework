"""Protocol fixture only: exercise the real worker without SDK/network dependencies."""
import importlib.metadata
import json
import os
from pathlib import Path
import sys
import time
import types
from types import SimpleNamespace

real_version = importlib.metadata.version
importlib.metadata.version = lambda name: "1.59.0" if name in ("openhands-sdk", "openhands-tools") else real_version(name)


class LLM:
    def __init__(self, **kwargs):
        assert kwargs["native_tool_calling"] is True
        assert kwargs["api_mode"] == "chat"
        assert isinstance(kwargs["timeout"], int)
        assert kwargs["stream"] is True
        assert kwargs["max_output_tokens"] == 32000
        assert kwargs["litellm_extra_body"]["reasoning_effort"] == "medium"
        assert kwargs["num_retries"] == 2
        self.options = kwargs


class AgentContext:
    def __init__(self, **kwargs):
        assert not kwargs["load_public_skills"]
        assert not kwargs["load_user_skills"]
        self.options = kwargs


class Agent:
    def __init__(self, **kwargs):
        self.options = kwargs

    def step(self, conversation, on_event, on_token=None):
        pass


class Tool:
    def __init__(self, name, **kwargs):
        self.name = name


class TerminalTool:
    name = "terminal"


class FileEditorTool:
    name = "file_editor"


class BrowserToolSet:
    name = "browser"


def event(kind, **data):
    return type(kind, (), {"model_dump": lambda self, **kwargs: data, **data})()


class Conversation:
    def __init__(self, **kwargs):
        self.options = kwargs
        self.id = "protocol-test-conversation"
        self.state = SimpleNamespace(execution_status=SimpleNamespace(value="idle"))
        self.conversation_stats = SimpleNamespace(get_combined_metrics=lambda: SimpleNamespace(model_dump=lambda **kwargs: {"accumulated_cost": 0.0}))
        assert kwargs["max_iteration_per_run"] > 0
        assert kwargs["delete_on_close"] is False

    def send_message(self, message):
        self.task = message

    def run(self):
        emit = self.options["callbacks"][0]
        self.options["agent"].step(self, emit)
        secret = self.options["agent"].options["llm"].options["api_key"]
        emit(event("SystemPromptEvent", system_prompt=self.options["agent"].options["agent_context"].options["system_message_suffix"], tools=["terminal", "file_editor"]))
        mode = os.environ.get("TEST_OPENHANDS_MODE", "finished")
        if mode == "timeout":
            time.sleep(10)
        if mode == "error":
            raise RuntimeError("test failure " + secret)
        workspace = Path(self.options["workspace"])
        is_react = (workspace / "src/main.jsx").exists()
        path = workspace / ("src/App.jsx" if is_react else "index.html")
        path.parent.mkdir(parents=True, exist_ok=True)
        source = "export default function App() { return <h1>Agent output</h1>; }\n" if is_react else "<!doctype html><html><body><h1>Agent output</h1></body></html>\n"
        emit(event("ActionEvent", tool_name="file_editor", action={"path": str(path), "content": source}))
        path.write_text(source)
        emit(event("ObservationEvent", tool_name="file_editor", observation={"result": "ok", "redaction_probe": secret}))
        print(secret, flush=True)
        if mode == "iteration_limit":
            self.state.execution_status.value = "error"
            emit(event("ConversationErrorEvent", code="MaxIterationsReached", detail="Agent reached maximum iterations limit"))
        elif mode == "modified_template":
            (workspace / "vite.config.mjs").write_text("// modified\n")
            self.state.execution_status.value = "finished"
        else:
            self.state.execution_status.value = "finished"

    def close(self):
        pass


for module_name, exports in {
    "openhands": {}, "openhands.sdk": {name: globals()[name] for name in ("LLM", "Agent", "AgentContext", "Conversation", "Tool")},
    "openhands.tools": {}, "openhands.tools.file_editor": {"FileEditorTool": FileEditorTool},
    "openhands.tools.terminal": {"TerminalTool": TerminalTool},
    "openhands.tools.browser_use": {"BrowserToolSet": BrowserToolSet},
}.items():
    module = types.ModuleType(module_name)
    module.__dict__.update(exports)
    sys.modules[module_name] = module
