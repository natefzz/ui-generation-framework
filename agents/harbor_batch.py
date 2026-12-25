"""Harbor owns trial scheduling; Node retains the benchmark generation contract."""
import asyncio
import contextlib
import json
import logging
import os
import secrets
import signal
import sys
from pathlib import Path

from harbor.agents.base import BaseAgent
from harbor.environments.docker.docker import DockerEnvironment
from harbor.job import Job
from harbor.models.job.config import JobConfig, RetryConfig
from harbor.models.trial.config import AgentConfig, EnvironmentConfig, TaskConfig, VerifierConfig

from harbor_runtime import Runtime, check_version
from harbor_output import StreamingOutputMixin, describe_error

REQUESTS = {}
PROVIDER_LIMITS = {}
MODEL_LIMITS = {}
ROOT = Path(__file__).resolve().parent.parent
JOB_NAME = ''


class PrivateDockerEnvironment(StreamingOutputMixin, DockerEnvironment):
    """Harbor defaults to bind-mounted logs. This benchmark uses copy-only artifacts."""
    def __init__(self, *args, **kwargs):
        kwargs['mounts'] = []
        super().__init__(*args, **kwargs)

    @property
    def capabilities(self):
        return super().capabilities.model_copy(update={'mounted': False})

    async def start(self, force_build):
        await super().start(force_build)
        await self.exec('mkdir -p /logs/agent /logs/verifier && chown -R 1000:1000 /logs', user='root', timeout_sec=20)


class PipelineAgent(BaseAgent):
    @staticmethod
    def name():
        return 'ui-benchmark-pipeline'

    def version(self):
        return '1'

    async def setup(self, environment):
        pass

    async def run(self, instruction, environment, context):
        run_id = instruction.strip()
        options = dict(REQUESTS[run_id])
        model = options['modelEntry']
        async with PROVIDER_LIMITS[model['provider']], MODEL_LIMITS[model['id']]:
            await self._pipeline(options, environment, context)

    async def _pipeline(self, options, environment, context):
        runtime = Runtime(environment)
        token = secrets.token_urlsafe(32)
        lock = asyncio.Lock()

        async def connection(reader, writer):
            try:
                while line := await reader.readline():
                    request = json.loads(line)
                    if not secrets.compare_digest(str(request.pop('token', '')), token):
                        break
                    async def emit(payload):
                        writer.write((json.dumps({'id': request['id'], **payload}) + '\n').encode())
                        await writer.drain()
                    try:
                        async with lock:
                            result = await runtime.dispatch(request, emit)
                        await emit({'kind': 'result', 'result': result})
                    except Exception as error:
                        await emit({'kind': 'error', 'error': describe_error(error)})
            except (ConnectionError, asyncio.IncompleteReadError):
                pass
            finally:
                writer.close()
                await writer.wait_closed()

        server = await asyncio.start_server(connection, '127.0.0.1', 0, limit=16 * 1024 * 1024)
        options['runtimeEndpoint'] = {'port': server.sockets[0].getsockname()[1], 'token': token}
        output_dir = Path(options['root']) / '.runs' / options['runId']
        output_dir.mkdir(parents=True, exist_ok=True)
        link = {'trialId': str(self.context_id), 'sessionId': self.session_id, 'jobName': JOB_NAME, 'trialDir': str(self.logs_dir.parent)}
        (output_dir / 'harbor-link.json').write_text(json.dumps(link))
        process = None
        try:
            process = await asyncio.create_subprocess_exec(
                options.pop('nodeExecutable'), '--import=tsx', str(ROOT / 'src/cli/run.ts'), 'worker',
                cwd=ROOT, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
                env={key: value for key, value in os.environ.items() if key in ('PATH', 'HOME', 'TMPDIR', 'HARBOR_PYTHON', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG')})
            stdout, _ = await process.communicate(json.dumps(options).encode())
            if process.returncode:
                raise RuntimeError(f'Benchmark runner exited {process.returncode}')
            result = json.loads((output_dir / 'result.json').read_text())
            result['harbor'] = link
            temporary = output_dir / 'result.json.tmp'
            temporary.write_text(json.dumps(result, ensure_ascii=False, indent=2))
            temporary.replace(output_dir / 'result.json')
            usage = result.get('usage') or ((result.get('agent') or {}).get('metrics') or {}).get('accumulated_token_usage') or {}
            context.n_input_tokens = usage.get('prompt_tokens')
            context.n_output_tokens = usage.get('completion_tokens')
            (self.logs_dir / 'benchmark-result.json').write_text(json.dumps({'runId': options['runId'], 'status': result['status']}))
        finally:
            if process and process.returncode is None:
                process.terminate()
                try:
                    await asyncio.wait_for(process.wait(), 20)
                except asyncio.TimeoutError:
                    process.kill()
                    await process.wait()
            server.close()
            await server.wait_closed()


async def main(request):
    global JOB_NAME
    check_version()
    JOB_NAME = request['jobName']
    REQUESTS.update({entry['runId']: entry for entry in request['executions']})
    concurrency = request['concurrency']
    for entry in request['executions']:
        model = entry['modelEntry']
        PROVIDER_LIMITS.setdefault(model['provider'], asyncio.Semaphore(request.get('providerConcurrency', {}).get(model['provider'], concurrency)))
        MODEL_LIMITS.setdefault(model['id'], asyncio.Semaphore(request.get('modelConcurrency', {}).get(model['id'], concurrency)))
    config = JobConfig(job_name=request['jobName'], jobs_dir=Path(request['jobsDir']),
        n_concurrent_trials=concurrency, n_attempts=1, quiet=True,
        retry=RetryConfig(max_retries=0),
        environment=EnvironmentConfig(import_path='harbor_batch:PrivateDockerEnvironment', delete=True, force_build=False,
            cpu_enforcement_policy='limit', memory_enforcement_policy='limit'),
        verifier=VerifierConfig(disable=True),
        agents=[AgentConfig(import_path='harbor_batch:PipelineAgent', override_timeout_sec=request['trialTimeoutMs'] / 1000)],
        tasks=[TaskConfig(path=Path(path)) for path in request['taskDirs']])
    # The job config only contains task IDs/paths, never model credentials.
    job = await Job.create(config)
    current = asyncio.current_task()
    for signum in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(signum, current.cancel)
    with contextlib.redirect_stdout(sys.stderr):
        result = await job.run()
    print(json.dumps({'jobId': str(result.id), 'trials': len(request['executions'])}), flush=True)


if __name__ == '__main__':
    sys.modules['harbor_batch'] = sys.modules[__name__]
    logging.basicConfig(stream=sys.stderr, level=logging.WARNING)
    try:
        asyncio.run(main(json.load(sys.stdin)))
    except asyncio.CancelledError:
        sys.exit(130)
