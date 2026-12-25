import { checkTrace, timingCases } from './traceChecks.ts';

const logsDir = process.argv[2];
for (const [name, count, duration] of Object.values(timingCases)) {
  checkTrace(name, count, duration, logsDir);
}
console.log(
  'Model timing checks passed for',
  Object.keys(timingCases).length,
  logsDir ? 'original logs.' : 'bundled traces.',
);
