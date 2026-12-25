import type { RunTrace } from './toSpans';

export function getRunOutcome({ backend, claudeResult, runError, runStatus }: RunTrace) {
  if (runStatus) return runStatus === 'pending' ? 'Unknown' : runStatus === 'rendered' ? 'Success' : 'Error';
  if (claudeResult) return claudeResult.isError ? 'Error' : 'Success';
  if (backend === 'openhands') return runError ? 'Error' : 'Success';
  return 'Unknown';
}
