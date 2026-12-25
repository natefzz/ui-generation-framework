import { useState, type KeyboardEvent, type ReactNode } from 'react';
import timeTrace from '../fixtures/physics-ball-sandbox__xfi4ns.json';
import type { ModelCall } from '../lib/modelCalls';
import type { RunTrace, Span } from '../lib/toSpans';
import { PreviewStatus } from './ResultPreview';
import {
  EventDetail,
  ModelRequestDetail,
  RunSummary,
  RunTimeSummary,
  SequenceLane,
  ToolCallSummary,
} from './Timeline';

const requestConfig = { model: 'gpt-6.2-sol', stream: true, max_tokens: 4096 };
const runConfig = { model: 'gpt-6.2-sol', stream: true, maxTokens: 4096, transportRetries: 2 };

function exampleRequest(
  number: number,
  startedAt: number,
  endedAt: number,
  inputTokens: number,
  outputTokens: number,
): ModelCall {
  return {
    requestId: `guide-request-${number}`,
    startedAt,
    endedAt,
    durationMs: endedAt - startedAt,
    status: 'success',
    timingSource: 'recorded',
    usage: { inputTokens, outputTokens },
  };
}

const firstRequest: ModelCall = {
  ...exampleRequest(1, 200, 2200, 1240, 168),
  requestConfig,
  availableTools: [
    {
      name: 'file_editor',
      description: 'Create, view, or edit files.',
      parameters: ['command', 'path', 'file_text'],
    },
    { name: 'terminal', description: 'Run a command in the terminal.', parameters: ['command'] },
    { name: 'browser_navigate', description: 'Navigate the browser to a URL.', parameters: ['url'] },
    { name: 'browser_get_state', description: 'Read the current browser state.' },
  ],
};
const secondRequest = exampleRequest(2, 2600, 3300, 1492, 90);
const thirdRequest = exampleRequest(3, 3700, 4380, 1673, 58);

const spans: Span[] = [
  {
    id: 'guide-create',
    index: 0,
    turn: 1,
    tool: 'file_editor',
    kind: 'FileEditorAction',
    args: 'create src/App.jsx',
    writeContent: 'export default function App() {\n  return <main>Welcome</main>;\n}',
    startedAt: 2290,
    endedAt: 2454,
    durationMs: 164,
    thinkMs: null,
    modelCallId: firstRequest.requestId,
    status: 'ok',
    output: 'File created successfully at: src/App.jsx',
    reasoning: 'Create the initial page component in the project.',
    message: '',
  },
  {
    id: 'guide-navigate',
    index: 1,
    turn: 1,
    tool: 'browser_navigate',
    kind: 'BrowserNavigateAction',
    args: 'http://localhost:5173/',
    startedAt: 2295,
    endedAt: 2551,
    durationMs: 256,
    thinkMs: null,
    modelCallId: firstRequest.requestId,
    status: 'ok',
    output: 'Navigated to http://localhost:5173/',
    reasoning: '',
    message: '',
  },
  {
    id: 'guide-terminal',
    index: 2,
    turn: 2,
    tool: 'terminal',
    kind: 'TerminalAction',
    args: 'cd /workspace && ls dist',
    startedAt: 3400,
    endedAt: 3650,
    durationMs: 250,
    thinkMs: null,
    modelCallId: secondRequest.requestId,
    status: 'error',
    output: "ls: cannot access 'dist': No such file or directory",
    reasoning: '',
    message: 'Check whether the compiled files are present.',
  },
  {
    id: 'guide-browser-state',
    index: 3,
    turn: 3,
    tool: 'browser_get_state',
    kind: 'BrowserGetStateAction',
    args: '',
    startedAt: 4500,
    endedAt: 4700,
    durationMs: 200,
    thinkMs: null,
    modelCallId: thirdRequest.requestId,
    status: 'ok',
    output: 'Page title: Welcome',
    reasoning: '',
    message: '',
  },
];

const exampleTrace: RunTrace = {
  backend: 'openhands',
  task: 'Build a welcome page.',
  startedAt: 0,
  totalMs: 5000,
  responses: 3,
  spans,
  modelCalls: [firstRequest, secondRequest, thirdRequest],
  tokenUsage: { inputTokens: 4405, outputTokens: 316, missingRequests: 0 },
};

const claudeShellExample: Span = {
  ...spans[2]!,
  id: 'guide-bash',
  tool: 'Bash',
  kind: '',
  args: 'ls src',
  status: 'ok',
  output: 'App.jsx\nmain.jsx',
  reasoning: 'Check the project’s source files.',
  message: 'I’ll list the files in src.',
};

function GuidePreview({ children }: { children: ReactNode }) {
  return <div className='border-b border-zinc-200 bg-zinc-50 px-4 py-2.5 sm:px-5'>{children}</div>;
}

const timelineRequestId = 'guide-first-request';

function TimelineExample() {
  const [selectedId, setSelectedId] = useState(spans[0]!.id);
  const selected = spans.find((span) => span.id === selectedId);
  const modelCall = exampleTrace.modelCalls?.find((call) => call.requestId === selected?.modelCallId);
  const inBatch = modelCall === firstRequest;

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown'))
      return;
    event.preventDefault();
    const ids = [timelineRequestId, ...spans.map((span) => span.id)];
    const nextIndex = ids.indexOf(selectedId) + (event.key === 'ArrowDown' ? 1 : -1);
    const next = ids[nextIndex];
    if (next) setSelectedId(next);
  }

  return (
    <GuidePreview>
      <div className='grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(18rem,24rem)]'>
        <div
          role='region'
          aria-label='Event timeline'
          tabIndex={0}
          onKeyDown={onKeyDown}
          className='min-w-0 overflow-x-auto rounded-lg border border-zinc-200 bg-white focus-visible:outline-2 focus-visible:outline-zinc-500'
        >
          <div className='min-w-[35rem]'>
            <SequenceLane
              spans={spans}
              selectedId={selectedId}
              onSelect={(span) => setSelectedId(span.id)}
              firstModelCall={firstRequest}
              firstRequestId={timelineRequestId}
              onSelectFirstModelCall={() => setSelectedId(timelineRequestId)}
            />
          </div>
        </div>
        <div className='min-w-0'>
          {selected ? (
            <EventDetail
              span={selected}
              claude={false}
              modelCall={modelCall}
              sharedCall={inBatch}
              batchStartedAt={inBatch ? spans[0]!.startedAt : undefined}
              legacyTiming={false}
            />
          ) : (
            <ModelRequestDetail call={firstRequest} runConfig={runConfig} />
          )}
        </div>
      </div>
    </GuidePreview>
  );
}

function EventDetailExample() {
  const [claude, setClaude] = useState(false);
  return (
    <GuidePreview>
      <div role='group' aria-label='Framework' className='mb-2 flex flex-wrap gap-2'>
        {(['OpenHands', 'Claude Code'] as const).map((framework) => {
          const isClaude = framework === 'Claude Code';
          return (
            <button
              key={framework}
              type='button'
              aria-pressed={claude === isClaude}
              onClick={() => setClaude(isClaude)}
              className='cursor-pointer rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-zinc-500 aria-pressed:border-zinc-800 aria-pressed:bg-zinc-800 aria-pressed:text-white'
            >
              {framework}
            </button>
          );
        })}
      </div>
      <EventDetail
        span={claude ? claudeShellExample : spans[2]!}
        claude={claude}
        modelCall={secondRequest}
        sharedCall={false}
        legacyTiming={false}
      />
    </GuidePreview>
  );
}

const examples = {
  run: (
    <GuidePreview>
      <RunSummary trace={exampleTrace} showResultVariants className='text-sm text-zinc-800' />
    </GuidePreview>
  ),
  time: (
    <GuidePreview>
      <RunTimeSummary trace={timeTrace as RunTrace} />
    </GuidePreview>
  ),
  tools: (
    <GuidePreview>
      <ToolCallSummary spans={spans} />
    </GuidePreview>
  ),
  timeline: <TimelineExample />,
  request: (
    <GuidePreview>
      <ModelRequestDetail call={firstRequest} runConfig={runConfig} />
    </GuidePreview>
  ),
  detail: <EventDetailExample />,
  preview: (
    <GuidePreview>
      <PreviewStatus message='This run has no built preview or screenshot.' compact />
    </GuidePreview>
  ),
  logs: null,
};

export type GuideSectionId = keyof typeof examples;

export function GuideExample({ section }: { section: GuideSectionId }) {
  return examples[section];
}
