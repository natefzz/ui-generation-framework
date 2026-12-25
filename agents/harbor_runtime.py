"""Pinned Harbor DockerEnvironment adapter. JSON-lines RPC, secrets only over stdin."""
import asyncio
import importlib.metadata
import io
import json
import logging
import os
import signal
import shlex
import sys
import tarfile
from pathlib import Path

from harbor_output import StreamingOutputMixin, describe_error

HARBOR_VERSION = '0.18.0'
WORKSPACE = '/opt/bench/workspace'


def check_version():
    if importlib.metadata.version('harbor') != HARBOR_VERSION:
        raise RuntimeError(f'Harbor must be {HARBOR_VERSION}; run bun run setup:harbor')


class Runtime:
    def __init__(self, environment=None):
        self.environment = environment
        self.owned = environment is None

    async def dispatch(self, request, emit):
        op = request['op']
        if op == 'start':
            from harbor.environments.docker.docker import DockerEnvironment
            from harbor.models.task.config import EnvironmentConfig, NetworkPolicy
            from harbor.models.trial.paths import TrialPaths
            class StreamingDockerEnvironment(StreamingOutputMixin, DockerEnvironment):
                pass
            root = Path(request['directory'])
            root.mkdir(parents=True, exist_ok=True)
            definition = root / 'environment'
            definition.mkdir(exist_ok=True)
            (definition / 'docker-compose.yaml').write_text(json.dumps({'services': {'main': {
                # The root keepalive survives freezing all Agent UID processes.
                # Every Agent/validation exec below explicitly uses UID 1000.
                'user': 'root', 'security_opt': ['no-new-privileges:true'],
                'pids_limit': 512, 'init': True,
            }}}))
            self.environment = StreamingDockerEnvironment(
                environment_dir=definition, environment_name='ui-bench',
                session_id=request['sessionId'], trial_paths=TrialPaths(trial_dir=root / 'trial'),
                task_env_config=EnvironmentConfig(docker_image=request['image'], workdir=WORKSPACE,
                    cpus=request['cpus'], memory_mb=request['memoryMb']),
                mounts=[], network_policy=NetworkPolicy(network_mode=request['network']),
                cpu_enforcement_policy='limit', memory_enforcement_policy='limit',
            )
            await asyncio.wait_for(self.environment.start(force_build=False), request['startupTimeoutMs'] / 1000)
            return {'harborVersion': HARBOR_VERSION}
        env = self.environment
        if env is None:
            raise RuntimeError('Docker environment has not started')
        if op == 'upload':
            # Ownership stays with the non-root container user, without a host bind mount.
            source = Path(request['source'])
            target = request['target']
            buffer = io.BytesIO()
            with tarfile.open(fileobj=buffer, mode='w') as archive:
                for path in sorted(source.rglob('*')):
                    if path.is_symlink():
                        raise ValueError(f'Symlink in trusted upload: {path}')
                    archive.add(path, arcname=path.relative_to(source).as_posix(), recursive=False)
            result = await env._run_docker_compose_command(
                ['exec', '--no-TTY', '--user', '1000:1000', 'main', 'tar', '-xf', '-', '--no-same-owner', '-C', target],
                stdin_data=buffer.getvalue(), timeout_sec=60)
            return {'code': result.return_code}
        if op == 'exec':
            async def output(line, stream):
                await emit({'kind': 'output', 'line': line, 'stream': stream})
            args = ['exec', '--no-TTY', '--user', request.get('user', '1000:1000'), '-w', request.get('cwd', WORKSPACE), 'main'] + request['args']
            try:
                result = await env._run_docker_compose_command(args, check=False,
                    stdin_data=request.get('input', '').encode(),
                    timeout_sec=max(1, int(request.get('timeoutMs', 120000) / 1000)), on_output=output)
                return {'code': result.return_code, 'output': result.stdout or '', 'timedOut': False}
            except asyncio.TimeoutError:
                # Terminating docker exec alone does not terminate its container processes.
                await env.stop_service('main')
                return {'code': None, 'output': '', 'timedOut': True}
        if op == 'snapshot':
            # Freeze all non-root Agent processes before trusted root collection.
            await env.exec('pkill -KILL -u 1000 || true', user='root', timeout_sec=10)
            result = await env.exec('python /opt/bench/agents/export_workspace.py', user='root', timeout_sec=20)
            await env.stop_service('main')
            return json.loads(result.stdout or '{}')
        if op == 'agentArtifacts':
            result = await env.exec('python /opt/bench/agents/export_workspace.py --artifacts', user='root', timeout_sec=20)
            return json.loads(result.stdout or '{}')
        if op == 'download':
            target = Path(request['target'])
            target.mkdir(parents=True, exist_ok=True)
            await env.download_dir(request['source'], target)
            return {}
        if op == 'stop':
            if self.owned:
                await env.stop(delete=True)
                self.environment = None
            return {}
        raise ValueError(f'Unknown runtime operation: {op}')

    async def close(self):
        if self.owned and self.environment is not None:
            await asyncio.shield(self.environment.stop(delete=True))
            self.environment = None


async def serve_stdio():
    check_version()
    runtime = Runtime()
    current = asyncio.current_task()
    for signum in (signal.SIGTERM, signal.SIGINT):
        asyncio.get_running_loop().add_signal_handler(signum, current.cancel)
    try:
        while line := await asyncio.to_thread(sys.stdin.readline):
            request = json.loads(line)
            async def emit(payload):
                print(json.dumps({'id': request['id'], **payload}), flush=True)
            try:
                result = await runtime.dispatch(request, emit)
                await emit({'kind': 'result', 'result': result})
            except Exception as error:
                # Do not interpolate command/input arguments (may contain credentials).
                await emit({'kind': 'error', 'error': describe_error(error)})
    finally:
        await runtime.close()


if __name__ == '__main__':
    logging.basicConfig(stream=sys.stderr, level=logging.WARNING)
    if '--check' in sys.argv:
        check_version()
        print(f'Harbor {HARBOR_VERSION}')
    else:
        asyncio.run(serve_stdio())
