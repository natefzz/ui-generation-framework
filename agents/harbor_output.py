"""Bounded, chunk-based Docker output collection shared by single runs and jobs."""
import asyncio

MAX_RECORD_BYTES = 16 * 1024 * 1024
OUTPUT_TAIL_BYTES = 2 * 1024 * 1024


class OutputLimitError(RuntimeError):
    pass


def describe_error(error, limit=2000):
    """Expose nested causes without dumping commands, stack locals or stdin."""
    lines = []
    seen = set()

    def visit(item, depth=0):
        if id(item) in seen or depth > 6 or len(lines) >= 12:
            return
        seen.add(id(item))
        lines.append('  ' * depth + type(item).__name__ + ': ' + str(item)[:240])
        for child in getattr(item, 'exceptions', ()):
            visit(child, depth + 1)
        cause = item.__cause__ or (None if item.__suppress_context__ else item.__context__)
        if cause is not None:
            visit(cause, depth + 1)

    visit(error)
    return '\n'.join(lines)[:limit]


async def _terminate_and_drain(process):
    # Waiting without draining a full stdout pipe can deadlock even after kill().
    async def discard():
        if process.stdout is not None:
            while await process.stdout.read(64 * 1024):
                pass

    drain = asyncio.create_task(discard())
    try:
        if process.returncode is None:
            try:
                process.terminate()
            except ProcessLookupError:
                pass
        try:
            await asyncio.wait_for(process.wait(), 5)
        except asyncio.TimeoutError:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            await process.wait()
    finally:
        drain.cancel()
        await asyncio.gather(drain, return_exceptions=True)


async def collect_process_output(process, *, timeout_sec, stdin_data=None, on_output,
                                 max_record_bytes=MAX_RECORD_BYTES, tail_bytes=OUTPUT_TAIL_BYTES):
    """Preserve complete UTF-8 records without StreamReader.readline's 64 KiB cap.

    All records reach the callback; only the returned diagnostic tail is truncated.
    Oversized records fail explicitly rather than splitting/corrupting event JSON.
    """
    if process.stdout is None:
        raise RuntimeError('Streaming requires a captured stdout pipe')
    tail = bytearray()

    async def write_stdin():
        if stdin_data is None:
            return
        if process.stdin is None:
            raise RuntimeError('stdin_data requires a stdin pipe')
        try:
            process.stdin.write(stdin_data)
            await process.stdin.drain()
            process.stdin.close()
            await process.stdin.wait_closed()
        except (BrokenPipeError, ConnectionResetError):
            pass  # Match communicate(): a child may exit before consuming stdin.

    async def read_stdout():
        pending = bytearray()

        async def emit(raw):
            if len(raw) > max_record_bytes:
                raise OutputLimitError(f'Docker output record exceeds {max_record_bytes} bytes')
            await on_output(raw.decode('utf-8', errors='replace'), 'stdout')

        while chunk := await process.stdout.read(64 * 1024):
            tail.extend(chunk)
            if len(tail) > tail_bytes:
                del tail[:-tail_bytes]
            scan_from = len(pending)
            pending.extend(chunk)
            while (end := pending.find(b'\n', scan_from)) >= 0:
                await emit(pending[:end + 1])
                del pending[:end + 1]
                scan_from = 0
            if len(pending) > max_record_bytes:
                raise OutputLimitError(f'Docker output record exceeds {max_record_bytes} bytes')
        if pending:
            await emit(pending)
        # The timeout also covers children which close stdout but keep running.
        await process.wait()

    async def run():
        async with asyncio.TaskGroup() as group:
            group.create_task(write_stdin())
            group.create_task(read_stdout())

    try:
        await asyncio.wait_for(run(), timeout_sec)
    except BaseException:
        await _terminate_and_drain(process)
        raise
    return tail.decode('utf-8', errors='replace'), process.returncode


class StreamingOutputMixin:
    """Override only Harbor's streamed collector, retaining its Docker lifecycle."""
    @staticmethod
    async def _collect_streamed_output(process, *, timeout_sec, stdin_data=None, on_output):
        from harbor.environments.base import ExecResult
        output, code = await collect_process_output(process, timeout_sec=timeout_sec,
                                                    stdin_data=stdin_data, on_output=on_output)
        return ExecResult(stdout=output or None, stderr=None, return_code=code)
