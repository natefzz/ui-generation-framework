import { useState, type KeyboardEvent, type ReactNode } from 'react';
import type { ModelCall } from '../lib/modelCalls';
import type { RunTrace, Span } from '../lib/toSpans';
import {
  EventDetail,
  ModelRequestDetail,
  RunSummary,
  RunTimeSummary,
  SequenceLane,
  ToolCallSummary,
} from './Timeline';

const requestConfig = {
  model: 'openai/gpt-6.2-sol',
  max_tokens: 32000,
  stream: true,
  reasoning_effort: 'medium',
};
const runConfig = {
  model: 'openai/gpt-6.2-sol',
  maxOutputTokens: 32000,
  stream: true,
  reasoning_effort: 'medium',
  protocol: 'openai',
  timeoutMs: 300000,
  transportRetries: 2,
};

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
const secondRequest = exampleRequest(2, 1800, 2450, 1492, 90);
const thirdRequest = exampleRequest(3, 61_000, 62_000, 1673, 58);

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
    startedAt: 2500,
    endedAt: 2750,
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
    startedAt: 63_000,
    endedAt: null,
    durationMs: null,
    thinkMs: null,
    modelCallId: thirdRequest.requestId,
    status: 'running',
    output: '',
    reasoning: '',
    message: '',
  },
];

const exampleTrace: RunTrace = {
  backend: 'openhands',
  task: 'Build a welcome page.',
  startedAt: 0,
  totalMs: 65_000,
  responses: 3,
  spans,
  modelCalls: [firstRequest, secondRequest, thirdRequest],
  tokenUsage: { inputTokens: 4405, outputTokens: 316, missingRequests: 0 },
};

const summaryExample: RunTrace = {
  ...exampleTrace,
  runError: 'The browser check timed out.',
  conversationErrorCode: 'tool_timeout',
  tokenUsage: { inputTokens: 2732, outputTokens: 258, missingRequests: 1 },
};

const timingRequest = exampleRequest(1, 0, 5000, 1240, 168);
const overlappingRequest = exampleRequest(2, 4500, 7500, 1492, 90);
const timeExample: RunTrace = {
  ...exampleTrace,
  totalMs: 10_000,
  spans: [{ ...spans[0]!, startedAt: 6000, endedAt: 10_000, durationMs: 4000 }],
  modelCalls: [timingRequest],
};

const toolExamples = [
  ...spans,
  ...[
    { tool: 'Bash', args: 'npm run build | tail -20' },
    { tool: 'Write', args: 'src/App.jsx' },
    { tool: 'Edit', args: 'src/App.jsx' },
    { tool: 'Read', args: 'src/App.jsx' },
    { tool: 'finish', args: '' },
  ].map(({ tool, args }, index) => ({
    ...spans[0]!,
    id: `guide-tool-${index}`,
    tool,
    args,
  })),
];

const timelineSpans: Span[] = [
  ...spans,
  {
    id: 'guide-text',
    index: 4,
    turn: 4,
    tool: 'text',
    kind: '',
    args: 'The welcome page is ready. The browser check is still pending.',
    startedAt: 64_000,
    endedAt: 64_000,
    durationMs: 0,
    thinkMs: null,
    status: 'ok',
    output: '',
    reasoning: '',
    message: 'The welcome page is ready. The browser check is still pending.',
  },
  {
    id: 'guide-conversation-error',
    index: 5,
    turn: 4,
    tool: 'conversation_error',
    kind: '',
    args: 'The browser check timed out.',
    startedAt: 65_000,
    endedAt: 65_000,
    durationMs: 0,
    thinkMs: null,
    status: 'error',
    output: '',
    reasoning: '',
    message: 'The browser check timed out.',
  },
];

const openHandsDetailExample: Span = {
  ...spans[2]!,
  reasoning: 'Check the build output before opening the preview.',
  writeContent: spans[0]!.writeContent,
};

const claudeDetailExample: Span = {
  ...openHandsDetailExample,
  id: 'guide-bash',
  tool: 'Bash',
  kind: '',
  reasoning: 'Check whether the build has produced its output directory.',
  message: 'I’ll check for the dist directory.',
};

function GuidePreview({ children }: { children: ReactNode }) {
  return <div className='border-b border-zinc-200 bg-zinc-50 px-4 py-2.5 sm:px-5'>{children}</div>;
}

const timelineRequestId = 'guide-first-request';

function TimelineExample() {
  const [selectedId, setSelectedId] = useState(timelineSpans[0]!.id);
  const selected = timelineSpans.find((span) => span.id === selectedId);
  const modelCall = exampleTrace.modelCalls?.find((call) => call.requestId === selected?.modelCallId);
  const inBatch = modelCall === firstRequest;

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown'))
      return;
    event.preventDefault();
    const ids = [timelineRequestId, ...timelineSpans.map((span) => span.id)];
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
              spans={timelineSpans}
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
              batchStartedAt={inBatch ? timelineSpans[0]!.startedAt : undefined}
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
  return (
    <GuidePreview>
      <p className='mb-2 text-xs text-zinc-600'>Each example combines fields from different tool calls.</p>
      <div className='grid auto-rows-fr gap-3 md:grid-cols-2'>
        {[
          { framework: 'OpenHands', span: openHandsDetailExample, claude: false },
          { framework: 'Claude Code', span: claudeDetailExample, claude: true },
        ].map(({ framework, span, claude }) => (
          <div key={framework} className='grid min-w-0 grid-rows-[auto_1fr]'>
            <h4 className='mb-2 text-xs font-semibold text-zinc-700'>{framework}</h4>
            <EventDetail
              span={span}
              claude={claude}
              modelCall={secondRequest}
              sharedCall
              batchStartedAt={span.startedAt}
              legacyTiming={false}
              showStatusVariants
            />
          </div>
        ))}
      </div>
    </GuidePreview>
  );
}

const examples = {
  run: (
    <GuidePreview>
      <RunSummary
        trace={summaryExample}
        showResultVariants
        showMissingTokenVariants
        className='text-sm text-zinc-800'
      />
    </GuidePreview>
  ),
  time: (
    <GuidePreview>
      <p className='mb-2 text-xs text-zinc-600'>
        Model response time is shown without and with overlapping requests.
      </p>
      <RunTimeSummary trace={timeExample} comparisonModelCalls={[timingRequest, overlappingRequest]} />
    </GuidePreview>
  ),
  tools: (
    <GuidePreview>
      <ToolCallSummary spans={toolExamples} />
    </GuidePreview>
  ),
  timeline: <TimelineExample />,
  request: (
    <GuidePreview>
      <ModelRequestDetail call={firstRequest} runConfig={runConfig} showUnavailableVariants />
    </GuidePreview>
  ),
  detail: <EventDetailExample />,
  preview: null,
};

export type GuideSectionId = keyof typeof examples;

export function GuideExample({ section }: { section: GuideSectionId }) {
  return examples[section];
}
