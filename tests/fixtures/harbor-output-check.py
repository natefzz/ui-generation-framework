"""Regression checks for Docker streaming, without Docker or Harbor installation."""
import asyncio
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'agents'))
from harbor_output import collect_process_output, describe_error


class OutputTests(unittest.IsolatedAsyncioTestCase):
    async def process(self, script):
        return await asyncio.create_subprocess_exec(sys.executable, '-c', script,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT)

    async def test_large_json_unicode_stdin_and_unterminated_final_record(self):
        event = 'BENCH_EVENT_JSON=' + json.dumps({'content': 'Large source🙂\n' * 16000}, ensure_ascii=False)
        expected = 'ready\n' + event + '\nfinished without newline'
        process = await self.process('import sys, os; data=sys.stdin.buffer.read(); '
            '[os.write(1, data[i:i+65535]) for i in range(0,len(data),65535)]')
        lines = []
        async def output(line, stream):
            self.assertEqual(stream, 'stdout')
            lines.append(line)
        tail, code = await collect_process_output(process, timeout_sec=5,
            stdin_data=expected.encode(), on_output=output)
        self.assertEqual(code, 0)
        self.assertEqual(lines, ['ready\n', event + '\n', 'finished without newline'])
        self.assertEqual(tail, expected)
        json.loads(lines[1][len('BENCH_EVENT_JSON='):])

    async def test_only_diagnostic_tail_is_bounded(self):
        process = await self.process('import sys; sys.stdin.read(); '
            'sys.stdout.write(("x"*100000+"\\n")*30)')
        count = 0
        async def output(line, stream):
            nonlocal count
            count += 1
            self.assertEqual(len(line), 100001)
        tail, code = await collect_process_output(process, timeout_sec=5,
            stdin_data=b'{}', on_output=output, tail_bytes=1024)
        self.assertEqual(code, 0)
        self.assertEqual(count, 30)
        self.assertEqual(tail, 'x' * 1023 + '\n')

    async def test_oversized_record_is_explicit_and_child_is_reaped(self):
        process = await self.process('import sys, time; sys.stdin.read(); '
            'sys.stdout.write("x"*2000000); sys.stdout.flush(); time.sleep(30)')
        async def output(line, stream):
            self.fail('Oversized record must not be delivered as corrupt fragments')
        with self.assertRaises(ExceptionGroup) as caught:
            await collect_process_output(process, timeout_sec=5, stdin_data=b'{}',
                on_output=output, max_record_bytes=100000)
        self.assertIn('OutputLimitError: Docker output record exceeds 100000 bytes', describe_error(caught.exception))
        self.assertIsNotNone(process.returncode)

    async def test_timeout_covers_closed_stdout_and_reaps_child(self):
        process = await self.process('import os, time; os.close(1); time.sleep(30)')
        async def output(line, stream):
            pass
        with self.assertRaises(TimeoutError):
            await collect_process_output(process, timeout_sec=0.2, stdin_data=b'{}', on_output=output)
        self.assertIsNotNone(process.returncode)

    async def test_callback_errors_retain_nested_cause_and_reap_child(self):
        process = await self.process('import sys,time; print("event",flush=True); time.sleep(30)')
        async def output(line, stream):
            raise ValueError('callback failed')
        with self.assertRaises(ExceptionGroup) as caught:
            await collect_process_output(process, timeout_sec=5, stdin_data=b'{}', on_output=output)
        self.assertIn('ValueError: callback failed', describe_error(caught.exception))
        self.assertIsNotNone(process.returncode)

    def test_exception_group_and_chained_errors_are_bounded(self):
        try:
            try:
                raise ValueError('Separator is found, but chunk is longer than limit')
            except ValueError as error:
                raise RuntimeError('stream failed') from error
        except RuntimeError as error:
            message = describe_error(ExceptionGroup('TaskGroup failed', [error]))
        self.assertIn('ValueError: Separator is found, but chunk is longer than limit', message)
        self.assertIn('RuntimeError: stream failed', message)
        self.assertLessEqual(len(message), 2000)


if __name__ == '__main__':
    unittest.main()
