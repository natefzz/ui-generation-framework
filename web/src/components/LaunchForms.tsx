import { useState, type FormEvent, type ReactNode } from 'react';
import { LuInfo } from 'react-icons/lu';
import { SidePanel } from './SidePanel';
import { NumberInput } from './NumberInput';
import { TaskDescriptions } from './TaskDescriptions';
import { ExecutionPlan } from './ExecutionPlan';
import { postJson } from '../api/client';
import type { Backend, BatchConfig, BatchEntry, Catalog, Framework, RunEntry } from '../api/types';

const toggle = <T extends string>(values: T[], value: T): T[] =>
  values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
const validNumber = (value: string, max: number) =>
  Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= max;
function runStatus(result?: RunEntry['result']) {
  if (!result) return 'Not started';
  if (result.status === 'rendered') return 'Complete';
  if (result.status === 'interrupted') return 'Interrupted';
  if (result.status !== 'pending') return 'Failed';
  return (
    (
      {
        queued: 'Queued',
        preparing: 'Preparing',
        generating: 'Generating',
        collecting: 'Collecting',
        validating: 'Validating',
        installing: 'Installing',
        building: 'Building',
        capturing: 'Capturing',
        complete: 'Complete',
      } as Record<string, string>
    )[result.phase ?? ''] ?? 'Running'
  );
}

function OptionGroup({
  label,
  options,
  values,
  onToggle,
  emptyMessage,
  headerAction,
}: {
  label: string;
  options: { value: string; label: string }[];
  values: string[];
  onToggle: (value: string) => void;
  emptyMessage?: string;
  headerAction?: ReactNode;
}) {
  return (
    <fieldset className='min-w-0 border-0 p-0'>
      <legend className='mb-2 text-xs text-zinc-600'>
        <span className='inline-flex h-5 items-center gap-1.5'>
          {label}
          {headerAction}
        </span>
      </legend>
      <div className='flex max-h-[7.5rem] flex-col items-start gap-0 overflow-y-auto overscroll-contain pr-1 [scrollbar-color:#d4d4d8_transparent] [scrollbar-width:thin] [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:border-0 [&::-webkit-scrollbar-thumb]:bg-zinc-300 [&::-webkit-scrollbar-track]:bg-transparent'>
        {options.map((option) => (
          <button
            type='button'
            role='checkbox'
            key={option.value}
            title={option.label}
            className='group inline-flex h-6 max-w-full shrink-0 cursor-pointer items-center gap-2 rounded border-0 bg-transparent px-0 text-left text-xs leading-5 text-zinc-800'
            aria-checked={values.includes(option.value)}
            onClick={() => onToggle(option.value)}
          >
            <span
              className='inline-flex size-4 shrink-0 items-center justify-center rounded-[.3rem] border border-zinc-300 bg-white text-white shadow-[0_1px_2px_#0000000d] group-hover:border-zinc-400 group-aria-checked:border-[#202020] group-aria-checked:bg-[#202020] group-aria-checked:shadow-none'
              aria-hidden='true'
            >
              <svg className='invisible size-3.5 group-aria-checked:visible' viewBox='0 0 16 16' fill='none'>
                <path
                  d='m3.5 8 3 3 6-6'
                  stroke='currentColor'
                  strokeWidth='2.2'
                  strokeLinecap='round'
                  strokeLinejoin='round'
                />
              </svg>
            </span>
            <span className='min-w-0 truncate'>{option.label}</span>
          </button>
        ))}
        {!options.length && (
          <p className='my-2 text-xs text-zinc-500' role='status'>
            {emptyMessage}
          </p>
        )}
      </div>
    </fieldset>
  );
}

export function LaunchForms({
  catalog,
  busy,
  runs,
  batches,
  onRun,
  onBatch,
}: {
  catalog: Catalog | null;
  busy: boolean;
  runs: RunEntry[];
  batches: BatchEntry[];
  onRun: (id: string) => void;
  onBatch: (config: BatchConfig, resume?: boolean) => Promise<void>;
}) {
  const [backends, setBackends] = useState<Backend[]>(['direct']);
  const [frameworks, setFrameworks] = useState<Framework[]>(['react']);
  const [modelIds, setModelIds] = useState<string[] | null>(null);
  const [taskPaths, setTaskPaths] = useState<string[] | null>(null);
  const [attempts, setAttempts] = useState('1');
  const [concurrency, setConcurrency] = useState('1');
  const [iterations, setIterations] = useState<string | null>(null);
  const [timeout, setTimeoutMinutes] = useState<string | null>(null);
  const [batchName, setBatchName] = useState('');
  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [showTaskDescriptions, setShowTaskDescriptions] = useState(false);
  const [simulationMode, setSimulationMode] = useState(import.meta.env.DEV);
  const [trackedPlan, setTrackedPlan] = useState<{
    signature: string;
    kind: 'run' | 'batch';
    id: string;
  } | null>(null);
  const tasks =
    catalog?.tasks.filter((item) =>
      taskPaths === null ? item === catalog.tasks[0] : taskPaths.includes(item.path),
    ) ?? [];
  const models =
    catalog?.models.filter((item) =>
      modelIds === null ? item === catalog.models[0] : modelIds.includes(item.id),
    ) ?? [];
  const selectedTasks = tasks.map((item) => item.path);
  const selectedModels = models.map((item) => item.id);
  const combinations = tasks.length * models.length * backends.length * frameworks.length;
  const trialCount = combinations * Number(attempts);
  const concurrencyLimit = Number.isSafeInteger(trialCount) && trialCount > 0 ? Math.min(trialCount, 32) : 1;
  if (Number(concurrency) > concurrencyLimit) setConcurrency(String(concurrencyLimit));
  const batch = trialCount > 1;
  const hasAgent = backends.some((backend) => backend !== 'direct');
  const iterationValue = iterations ?? String(catalog?.defaults.maxIterations ?? 20);
  const timeoutValue = timeout ?? String((catalog?.defaults.timeoutMs ?? 600000) / 60000);
  const planSignature = JSON.stringify([
    selectedTasks,
    selectedModels,
    backends,
    frameworks,
    attempts,
    timeoutValue,
    hasAgent ? iterationValue : null,
    batch ? concurrency : null,
    batch ? batchName.trim() : null,
  ]);
  const environments = [
    { id: 'openhands', label: 'OpenHands', available: catalog?.openhands.available ?? false },
    { id: 'claude-code', label: 'Claude Code', available: catalog?.claudeCode.available ?? false },
  ];
  const unavailable = environments.filter((item) => backends.includes(item.id as Backend) && !item.available);
  const validAgent = (!hasAgent || validNumber(iterationValue, 1000)) && validNumber(timeoutValue, 120);
  const validBatchName = !batchName.trim() || /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(batchName.trim());
  const blocked =
    busy ||
    submitting ||
    !combinations ||
    !validNumber(attempts, 100) ||
    trialCount > 10000 ||
    (batch && (!validNumber(concurrency, concurrencyLimit) || !validBatchName)) ||
    !validAgent ||
    (!simulationMode && unavailable.length > 0) ||
    (!simulationMode && Boolean(catalog?.errors.length));
  const status =
    message ||
    (busy
      ? 'A task or batch is already running.'
      : !simulationMode && catalog?.errors.length
        ? catalog.errors.join(' ')
        : !catalog
          ? 'Loading tasks and models…'
          : !combinations
            ? 'Select at least one option in each group.'
            : !validNumber(attempts, 100)
              ? 'Runs per combination must be a whole number from 1 to 100.'
              : trialCount > 10000
                ? 'A batch supports at most 10,000 runs.'
                : !simulationMode && unavailable.length
                  ? `${unavailable.map((item) => item.label).join(' and ')} is unavailable. Check the execution setup.`
                  : !validAgent
                    ? 'Check Time limit and, for agent runs, Maximum iterations.'
                    : batch && !validNumber(concurrency, concurrencyLimit)
                      ? `Concurrent trials must be a whole number from 1 to ${concurrencyLimit}.`
                      : batch && !validBatchName
                        ? 'Enter a valid batch name.'
                        : '');

  function changeValue(setter: (value: string) => void, value: string) {
    setter(value);
    setMessage('');
  }

  async function launch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked) return;
    const agentOptions = {
      maxIterations: hasAgent ? Number(iterationValue) : (catalog?.defaults.maxIterations ?? 20),
      timeoutMs: Number(timeoutValue) * 60000,
    };
    setSubmitting(true);
    setMessage('');
    try {
      if (simulationMode) {
        const receipt = await postJson<{ runId?: string; batchId?: string }>('/api/dev/simulate', {
          requestId: crypto.randomUUID(),
          config: {
            id: batch
              ? batchName.trim() || `simulation-${crypto.randomUUID()}`
              : `simulation-${crypto.randomUUID()}`,
            tasks: selectedTasks,
            models: selectedModels,
            backends,
            frameworks,
            nAttempts: Number(attempts),
            concurrency: Number(concurrency),
            agentOptions,
          },
        });
        if (receipt.batchId) setTrackedPlan({ signature: planSignature, kind: 'batch', id: receipt.batchId });
        else if (receipt.runId) {
          setTrackedPlan({ signature: planSignature, kind: 'run', id: receipt.runId });
          onRun(receipt.runId);
        } else throw new Error('The simulation did not return a run or batch ID.');
        return;
      }
      if (batch) {
        const id = batchName.trim() || `batch-${crypto.randomUUID()}`;
        await onBatch({
          id,
          tasks: selectedTasks,
          models: selectedModels,
          backends,
          frameworks,
          nAttempts: Number(attempts),
          concurrency: Number(concurrency),
          agentOptions,
        });
        setTrackedPlan({ signature: planSignature, kind: 'batch', id });
      } else {
        const receipt = await postJson<{ runId: string }>('/api/runs', {
          requestId: crypto.randomUUID(),
          task: selectedTasks[0],
          modelId: selectedModels[0],
          framework: frameworks[0],
          backend: backends[0],
          timeoutMs: agentOptions.timeoutMs,
          ...(hasAgent ? { maxIterations: agentOptions.maxIterations } : {}),
        });
        setTrackedPlan({ signature: planSignature, kind: 'run', id: receipt.runId });
        onRun(receipt.runId);
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  }

  let planStatuses: Record<number, string> = {};
  if (trackedPlan?.signature === planSignature && trackedPlan.kind === 'batch') {
    const entry = batches.find((item) => item.manifest.batchId === trackedPlan.id);
    planStatuses = Object.fromEntries(
      (entry?.manifest.trials ?? []).flatMap((trial, index) => {
        const execution = entry?.state.trials?.[trial.trialId]?.at(-1);
        const run = runs.find((item) => item.result.runId === execution?.runId)?.result;
        const label = run
          ? runStatus(run)
          : execution?.state === 'interrupted'
            ? 'Interrupted'
            : execution?.state === 'running'
              ? 'Generating'
              : execution?.state === 'finished'
                ? execution.status === 'rendered'
                  ? 'Complete'
                  : 'Failed'
                : 'Queued';
        return [[index + 1, label]];
      }),
    );
  } else if (trackedPlan?.signature === planSignature && trackedPlan.kind === 'run') {
    const run = runs.find((item) => item.result.runId === trackedPlan.id)?.result;
    planStatuses = { 1: runStatus(run) === 'Not started' ? 'Queued' : runStatus(run) };
  }

  const buttonText = submitting
    ? simulationMode
      ? 'Submitting simulation…'
      : 'Submitting…'
    : busy
      ? 'Running…'
      : !catalog
        ? 'Loading…'
        : blocked
          ? 'Check settings'
          : message
            ? 'Retry ↗'
            : simulationMode
              ? `Simulate ${trialCount.toLocaleString('en-US')} ${trialCount === 1 ? 'run' : 'runs'} ↗`
              : batch
                ? `Start ${trialCount.toLocaleString('en-US')} runs ↗`
                : 'Start run ↗';
  const submissionError = submitting ? '' : message;

  return (
    <>
      <section className='rounded-xl border border-zinc-200 bg-white p-4' aria-labelledby='launch-title'>
        <div className='flex items-center justify-between gap-4'>
          <h2 id='launch-title' className='text-lg font-semibold'>
            Generate
          </h2>
          {import.meta.env.DEV && (
            <label
              className='inline-flex shrink-0 cursor-pointer items-center gap-2 text-xs text-zinc-600'
              title='Uses a local mock model response, then runs the real Docker validation, build, and preview capture. No model API is called.'
            >
              <input
                type='checkbox'
                checked={simulationMode}
                disabled={submitting}
                onChange={(event) => {
                  setSimulationMode(event.target.checked);
                  setTrackedPlan(null);
                  setMessage('');
                }}
                className='size-3.5 accent-zinc-900'
              />
              Mock run
            </label>
          )}
        </div>
        <form onSubmit={launch}>
          <fieldset className='m-0 min-w-0 border-0 p-0' disabled={submitting}>
            <div className='my-3 flex flex-wrap items-stretch gap-y-4 [&>fieldset]:pr-5 [&>fieldset+fieldset]:border-l [&>fieldset+fieldset]:border-zinc-200 [&>fieldset+fieldset]:pl-5 [&>fieldset:last-child]:pr-0'>
              <OptionGroup
                label='Task'
                options={catalog?.tasks.map((item) => ({ value: item.path, label: item.id })) ?? []}
                values={selectedTasks}
                onToggle={(value) => {
                  setTaskPaths(toggle(selectedTasks, value));
                  setMessage('');
                }}
                emptyMessage={catalog ? 'No tasks available.' : 'Loading tasks…'}
                headerAction={
                  <button
                    type='button'
                    aria-label='View task descriptions'
                    title='View task descriptions'
                    aria-haspopup='dialog'
                    aria-expanded={showTaskDescriptions}
                    aria-controls='task-descriptions-drawer'
                    onClick={() => setShowTaskDescriptions(true)}
                    className='inline-flex size-5 cursor-pointer items-center justify-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700'
                  >
                    <LuInfo className='size-3.5' aria-hidden='true' />
                  </button>
                }
              />
              <OptionGroup
                label='Model'
                options={catalog?.models.map((item) => ({ value: item.id, label: item.id })) ?? []}
                values={selectedModels}
                onToggle={(value) => {
                  setModelIds(toggle(selectedModels, value));
                  setMessage('');
                }}
                emptyMessage={catalog ? 'No models available.' : 'Loading models…'}
              />
              <OptionGroup
                label='Output stack'
                options={[
                  { value: 'react', label: 'React' },
                  { value: 'vanilla', label: 'HTML / CSS / JS' },
                ]}
                values={frameworks}
                onToggle={(value) => {
                  setFrameworks(toggle(frameworks, value as Framework));
                  setMessage('');
                }}
              />
              <OptionGroup
                label='Execution mode'
                options={[
                  { value: 'direct', label: 'One-shot' },
                  { value: 'openhands', label: 'OpenHands' },
                  { value: 'claude-code', label: 'Claude Code' },
                ]}
                values={backends}
                onToggle={(value) => {
                  setBackends(toggle(backends, value as Backend));
                  setMessage('');
                }}
              />
            </div>
            <div className='mt-4 flex flex-wrap items-end gap-4 border-t border-zinc-100 pt-3'>
              <div title='Generation time limit for each run, including One-shot. Installation and build time are separate.'>
                <NumberInput
                  label='Time limit (minutes)'
                  name='timeout'
                  min={1}
                  max={120}
                  value={timeoutValue}
                  onValueChange={(value) => changeValue(setTimeoutMinutes, value)}
                />
              </div>
              <NumberInput
                label='Runs per combination'
                name='attempts'
                min={1}
                max={100}
                value={attempts}
                onValueChange={(value) => changeValue(setAttempts, value)}
              />
              <div
                title={
                  batch
                    ? 'Maximum number of runs to execute at the same time.'
                    : 'Available when more than one run is selected.'
                }
              >
                <NumberInput
                  label='Concurrent trials'
                  name='concurrency'
                  min={1}
                  max={concurrencyLimit}
                  value={concurrency}
                  disabled={!batch}
                  onValueChange={(value) => changeValue(setConcurrency, value)}
                />
              </div>
              <div title='Applies to OpenHands and Claude Code runs.'>
                <NumberInput
                  label='Maximum iterations'
                  name='iterations'
                  min={1}
                  max={1000}
                  value={iterationValue}
                  disabled={!hasAgent}
                  onValueChange={(value) => changeValue(setIterations, value)}
                />
              </div>
              <label
                className={`flex w-56 max-w-full flex-col gap-1.5 text-xs text-zinc-600 ${!batch ? 'opacity-45' : ''}`}
                title='Used for batches only. Leave blank to generate a name automatically.'
              >
                Batch name (optional)
                <input
                  name='id'
                  value={batchName}
                  onChange={(event) => changeValue(setBatchName, event.target.value)}
                  disabled={!batch}
                  placeholder='Generated automatically'
                  maxLength={80}
                  className='h-8 min-w-0 rounded-lg border border-zinc-200 bg-white px-2.5 text-xs text-zinc-900 shadow-xs outline-none focus:ring-1 focus:ring-zinc-400 disabled:bg-zinc-50 disabled:text-zinc-400 disabled:opacity-45'
                />
              </label>
            </div>
          </fieldset>
          <div className='mt-4 border-t border-zinc-100 pt-3 text-xs text-zinc-500'>
            <div className='grid grid-cols-[minmax(0,1fr)_auto] items-end gap-3'>
              <ExecutionPlan
                selection={{ tasks, models, backends, frameworks, attempts: Number(attempts) }}
                statuses={planStatuses}
              />
              <div className='flex w-36 shrink-0 flex-col items-end gap-1'>
                <p
                  className='h-4 w-full truncate text-right text-[.625rem] text-red-700'
                  aria-live='polite'
                  title={submissionError || undefined}
                >
                  {submissionError || '\u00a0'}
                </p>
                <button
                  id='start-run'
                  className='h-8 w-full rounded-md border border-zinc-900 bg-zinc-900 px-2.5 text-xs text-white'
                  disabled={blocked}
                  type='submit'
                  title={status || undefined}
                  aria-live='polite'
                  aria-busy={submitting}
                >
                  {buttonText}
                </button>
              </div>
            </div>
          </div>
        </form>
      </section>
      <SidePanel
        id='task-descriptions-drawer'
        open={showTaskDescriptions}
        title='Task descriptions'
        onClose={() => setShowTaskDescriptions(false)}
      >
        <TaskDescriptions tasks={catalog?.tasks ?? []} />
      </SidePanel>
    </>
  );
}
