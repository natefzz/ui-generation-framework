"""Claude Code PreToolUse hook: bound tools before execution, including parallel calls."""
import fcntl
import json
import os
import sys

request = json.load(sys.stdin)
with open(os.environ['BENCH_CLAUDE_BUDGET_FILE'], 'r+') as file:
    fcntl.flock(file, fcntl.LOCK_EX)
    state = json.load(file)
    limit = state.get('limit')
    allowed = not limit or state['count'] < limit
    if allowed:
        state['count'] += 1
    else:
        state['stopReason'] = 'tool_call_limit'
    file.seek(0); json.dump(state, file); file.truncate(); file.flush()
    fcntl.flock(file, fcntl.LOCK_UN)
print(json.dumps({'hookSpecificOutput': {'hookEventName': 'PreToolUse', 'permissionDecision': 'allow' if allowed else 'deny',
    'permissionDecisionReason': 'Benchmark tool budget' if not allowed else 'Benchmark Docker execution'}}))
