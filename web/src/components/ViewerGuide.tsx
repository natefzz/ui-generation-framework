import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react';
import { GuideExample, type GuideSectionId } from './GuideExamples';

const sourceDocs = {
  claudeResult: [
    'Claude Code result messages',
    'https://code.claude.com/docs/en/agent-sdk/agent-loop#handle-the-result',
  ],
  claudeMessages: [
    'Claude Code messages',
    'https://code.claude.com/docs/en/agent-sdk/agent-loop#message-types',
  ],
  claudeTools: ['Claude Code tools', 'https://code.claude.com/docs/en/tools-reference'],
  claudeBash: ['Claude Code Bash', 'https://code.claude.com/docs/en/tools-reference#bash-tool-behavior'],
  claudeToolCalls: [
    'Claude tool calls',
    'https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls',
  ],
  claudeToolDefinitions: [
    'Claude tool definitions',
    'https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools',
  ],
  claudeRequest: ['Claude Messages API', 'https://platform.claude.com/docs/en/api/http/messages/create'],
  claudeCaching: [
    'Claude prompt caching',
    'https://platform.claude.com/docs/en/build-with-claude/prompt-caching#tracking-cache-performance',
  ],
  claudeStreaming: [
    'Claude API streaming',
    'https://platform.claude.com/docs/en/build-with-claude/streaming',
  ],
  openHandsEvents: ['OpenHands events', 'https://docs.openhands.dev/sdk/arch/events#llm-convertible-events'],
  claudeThinking: [
    'Claude extended thinking',
    'https://platform.claude.com/docs/en/build-with-claude/extended-thinking',
  ],
  openHandsErrors: [
    'OpenHands error events',
    'https://docs.openhands.dev/sdk/arch/events#error-events-agent-vs-conversation',
  ],
  openHandsResponses: [
    'OpenHands model responses',
    'https://docs.openhands.dev/sdk/api-reference/openhands.sdk.llm#class-llmresponse',
  ],
  openHandsConfig: ['OpenHands model configuration', 'https://docs.openhands.dev/sdk/arch/llm'],
  openHandsTools: [
    'OpenHands tool definitions',
    'https://docs.openhands.dev/sdk/api-reference/openhands.sdk.tool',
  ],
} as const;

type Field = {
  label: string;
  source: string;
  references?: (keyof typeof sourceDocs)[];
  explanation: string | ReactElement;
};

type GuideTopic = {
  id: GuideSectionId;
  title: string;
  fields: Field[];
};

type GuideSection = GuideTopic | { id: 'events'; title: string; topics: GuideTopic[] };

const sections: GuideSection[] = [
  {
    id: 'run',
    title: 'Run overview',
    fields: [
      {
        label: 'Result',
        source:
          'Workbench `result.json` → `status` · Claude Code result message → `is_error`, `subtype` · OpenHands `ConversationErrorEvent` → `code`',
        references: ['claudeResult', 'openHandsErrors'],
        explanation: (
          <div className='space-y-1.5'>
            <p>
              <GuideText text='Workbench uses the recorded run status first. A `rendered` run shows Success, a pending run has no result label, and other statuses show Error.' />
            </p>
            <p>
              <GuideText text='When a trace has only agent records, Claude Code uses the result message’s `is_error` flag. OpenHands shows Error for a recorded conversation error and Success otherwise. Error labels can include a recorded code or an `error_` subtype.' />
            </p>
          </div>
        ),
      },
      {
        label: 'Responses',
        source:
          'Claude Code `ClaudeRawEvent` with `type: assistant` → `message.id`, `uuid` · OpenHands `ModelResponseEvent`',
        references: ['claudeMessages', 'openHandsResponses'],
        explanation:
          'Claude Code counts each top-level assistant message once by ID, excluding subagent messages and CLI notices. OpenHands counts each `ModelResponseEvent`.',
      },
      {
        label: 'Batches',
        source:
          'Claude Code assistant `message.id`, `tool_use.id`, and `ActionEvent.tool_call_id` · OpenHands `AgentIterationEvent.iterationNumber` or `iteration`, and `ActionEvent`',
        references: ['claudeToolCalls', 'openHandsEvents'],
        explanation:
          'Counts the groups shown in the event list for turns with at least two tool calls. Claude Code matches tool calls to an assistant message by tool call ID. OpenHands uses the recorded iteration number.',
      },
      {
        label: 'Input / output tokens',
        source: '`ModelResponseEvent` / `ModelErrorEvent` → `usage`',
        references: ['claudeCaching', 'openHandsResponses'],
        explanation: (
          <div className='space-y-1.5'>
            <p>
              <GuideText
                text={
                  'Input and output totals sum the reported usage across requests. The viewer prefers `prompt_tokens` and `completion_tokens`, with `input_tokens` and `output_tokens` as fallbacks. Context sent again can count again. A dash means no count is available, and Incomplete usage marks requests with missing counts.'
                }
              />
            </p>
            <p>
              <GuideText text='For Anthropic-format responses, the Claude Code runner includes cached reads and writes in `prompt_tokens`. OpenHands copies usage from the SDK response, where `prompt_tokens_details.cached_tokens`, when present, is part of `prompt_tokens`.' />
            </p>
          </div>
        ),
      },
    ],
  },
  {
    id: 'time',
    title: 'Time metrics',
    fields: [
      {
        label: 'Total',
        source: 'Earliest and latest recorded `event.timestamp`',
        explanation: 'Elapsed time covered by the log, including gaps between model requests and tool calls.',
      },
      {
        label: 'Model response time',
        source: '`ModelResponseEvent` / `ModelErrorEvent` → `elapsedMs` or request start and end timestamps',
        references: ['claudeStreaming', 'openHandsResponses'],
        explanation: 'Sums the known durations of model requests, including those that end in errors.',
      },
      {
        label: 'Tool time',
        source:
          '`ActionEvent.timestamp` → matching `ObservationEvent`, `AgentErrorEvent`, or `UserRejectObservation` timestamp',
        references: ['claudeToolCalls', 'openHandsEvents'],
        explanation:
          'The time covered by tool calls from dispatch to result. Overlapping portions count once. The total excludes gaps, calls without a recorded end, and the closing `finish` call.',
      },
      {
        label: 'Time percentages',
        source: 'Model response time or Tool time ÷ Total',
        explanation:
          'Gaps and missing timings can bring the combined share below 100%. Overlap between model requests, or between model and tool activity, can bring it above 100%.',
      },
    ],
  },
  {
    id: 'tools',
    title: 'Tool counts and labels',
    fields: [
      {
        label: 'Tool calls',
        source: '`ActionEvent`',
        references: ['claudeToolCalls', 'openHandsEvents'],
        explanation:
          'Counts each tool call separately, including calls in a batch. The `finish` call appears as a closing item and is excluded from the total.',
      },
      {
        label: 'Tool names, colors, and percentages',
        source: 'OpenHands `ActionEvent.tool_name` · Claude Code `tool_use.name`',
        references: ['claudeTools', 'openHandsTools'],
        explanation:
          '`terminal` and `Bash` are orange. `file_editor`, `Write`, `Edit`, and `Read` are blue. Browser tools are grouped under the purple `browser_*` label. Each percentage is the group’s count divided by Tool calls.',
      },
      {
        label: 'Red count in parentheses',
        source:
          'Claude Code `tool_result.is_error` · OpenHands tool error events and `ObservationEvent.observation` error flags or exit code',
        references: ['claudeToolCalls', 'openHandsErrors'],
        explanation:
          'The number of failed calls in the group. A shell call counts as one failure even if it contains several commands.',
      },
      {
        label: 'Operation counts and badges',
        source:
          'OpenHands `action.command` and `tool_name` · Claude Code `tool_use.input.command` and `tool_use.name`',
        explanation:
          'Hover over or focus a tool group to see its breakdown by file editor operation, browser tool, or shell command. Shell counts can include helpers and pipeline filters. Event badges identify the main operations in shell and file editor calls.',
      },
    ],
  },
  {
    id: 'events',
    title: 'Events',
    topics: [
      {
        id: 'timeline',
        title: 'Timeline',
        fields: [
          {
            label: 'First request sent',
            source:
              'First model request identified from `ModelRequestEvent`, `ModelResponseEvent`, or `ModelErrorEvent`',
            explanation:
              'Select this marker to open the initial request details. The connector to the first event shows the request duration.',
          },
          {
            label: 'Turn number and event title',
            source:
              'OpenHands `AgentIterationEvent.iterationNumber` or `iteration`, and `ActionEvent.tool_name` · Claude Code `message.id` and `tool_use.name`',
            references: ['claudeMessages', 'openHandsEvents'],
            explanation:
              'The turn number identifies the response or iteration that produced the event. Only the first row of a batch shows that number. The title identifies the tool, text reply, or framework notice.',
          },
          {
            label: 'Arguments and duration',
            source:
              'OpenHands `ActionEvent.action` or `MessageEvent.llm_message.content` · Claude Code `tool_use.input` or `message.content` · event `timestamp` values',
            references: ['claudeToolCalls', 'openHandsEvents'],
            explanation:
              'Each row shows the relevant tool input or response text. Standalone calls show their duration on the right. To see the duration of a call in a batch, open its details.',
          },
          {
            label: 'Batch of N and batch duration',
            source:
              'Within the batch, each `ActionEvent.timestamp` and its matching result or error `timestamp`',
            explanation:
              'The batch header shows the number of calls and the time they covered. Only completed calls contribute to the duration, and overlapping portions count once.',
          },
          {
            label: 'Connector time and Overlap',
            source: 'Current event `timestamp` minus the previous event’s matching result `timestamp`',
            explanation:
              'The connector shows the time between the end of the previous event or batch and the start of the next one. A batch ends when its last call finishes. Overlap means the next item started before the previous one ended. A dash means the previous end time is unavailable.',
          },
          {
            label: 'Minute markers and selection',
            source: 'Elapsed time from recorded `timestamp` values · selected event',
            explanation:
              'Minute markers show how much time has elapsed since the run began. Select a row to open its details. With the list focused, use the Up and Down arrow keys to move between rows.',
          },
        ],
      },
      {
        id: 'request',
        title: 'First request details',
        fields: [
          {
            label: 'Started at',
            source:
              '`ModelRequestEvent.startedAt` or `timestamp` · recorded response or error `startedAt` as a fallback',
            explanation:
              'The elapsed time from the start of the run to the first model request. A dash means the request start time is unavailable.',
          },
          {
            label: 'Input tokens',
            source:
              '`ModelResponseEvent` / `ModelErrorEvent` → `usage.prompt_tokens` or `usage.input_tokens`',
            references: ['claudeRequest', 'openHandsResponses'],
            explanation:
              'The number of input tokens reported for the first model request. See events linked to that request for its output token count.',
          },
          {
            label: 'Request configuration',
            source: '`ModelRequestEvent.model` and `parameters`',
            references: ['claudeRequest', 'openHandsConfig'],
            explanation:
              'The settings recorded for the first request, such as the model, streaming mode, output token limit, and reasoning effort.',
          },
          {
            label: 'Run configuration',
            source: '`result.json` → `agent.appliedParameters`',
            explanation:
              'Settings the runner applied to the entire run, such as the model protocol, timeout, or retry limit.',
          },
          {
            label: 'Available tools',
            source: '`SystemPromptEvent.tools[]` → `name` or `title`, `description`, and `input_schema`',
            references: ['claudeToolDefinitions', 'openHandsTools'],
            explanation:
              'The tools offered to the model on the first request. Expand a tool to see its recorded description and parameter names. An empty list appears as “No tools provided.” Missing tool data appears as “No tool list recorded.”',
          },
        ],
      },
      {
        id: 'detail',
        title: 'Event details',
        fields: [
          {
            label: 'Tool, operation, and status',
            source:
              'Claude Code `tool_use.name`, `tool_use.input.command`, and `tool_result.is_error` · OpenHands `ActionEvent.tool_name`, `action.command`, and tool result or error records',
            references: ['claudeToolCalls', 'openHandsErrors'],
            explanation:
              'The header identifies the tool and shows operation badges for shell and file editor calls. A call with no recorded result shows `running`. A failure or rejection shows `error`. Other completed calls show `ok`.',
          },
          {
            label: 'Started at and Duration',
            source:
              'Event `timestamp` relative to the earliest recorded `timestamp` · matching result or error `timestamp` minus `ActionEvent.timestamp`',
            explanation:
              'Started at shows when the event began relative to the run start. Duration measures the time from the call to its result. For a completed call in a batch, the range in parentheses shows its start and end relative to the first call in that batch.',
          },
          {
            label: 'Model response time and tokens',
            source:
              'Linked `ModelRequestEvent` and `ModelResponseEvent` / `ModelErrorEvent` → `elapsedMs`, timestamps, and `usage`',
            references: ['claudeStreaming', 'openHandsResponses'],
            explanation:
              'The duration and token usage of the model request linked to the event. Multiple events can show the same request’s usage, which counts once in the run totals. Token counts appear only when the event has a linked request.',
          },
          {
            label: 'Command',
            source: 'OpenHands `action.command` · Claude Code `tool_use.input.command`',
            references: ['claudeBash', 'openHandsTools'],
            explanation:
              'For a failed shell call, the detail panel shows the submitted command in its own block.',
          },
          {
            label: 'Observation / Tool result',
            source: 'OpenHands `ObservationEvent.observation` · Claude Code `tool_result.content`',
            references: ['openHandsEvents', 'claudeToolCalls'],
            explanation:
              'Shows the output returned by the tool. OpenHands labels it Observation, and its terminal output can include the echoed command. Claude Code labels it Tool result and matches it to the call by `tool_use_id`.',
          },
          {
            label: 'Reasoning / Thinking · Thought / Text',
            source:
              'OpenHands `ActionEvent.reasoning_content`, `thought[]`, and `MessageEvent.llm_message` · Claude Code assistant `message.content[]`',
            references: ['openHandsEvents', 'claudeThinking'],
            explanation: (
              <div className='space-y-1.5'>
                <p>
                  OpenHands uses Reasoning for recorded reasoning and Thought for text that accompanies an
                  action, reply, or notice. Claude Code uses Thinking and Text. For a Claude Code response
                  with multiple tool calls, those blocks appear on the first call.
                </p>
                <p>
                  <GuideText
                    text={
                      'Claude Code’s Thinking block can also show a notice for a signature without text, a `redacted_thinking` block, or a block with neither text nor a signature.'
                    }
                  />
                </p>
              </div>
            ),
          },
          {
            label: 'Write content',
            source:
              'Claude Code `tool_use.input.content` for `Write` · OpenHands `ActionEvent.action.file_text` for `file_editor` create',
            references: ['claudeTools', 'openHandsTools'],
            explanation:
              'The content submitted to a tool that creates a file. It can appear even if the write fails. For shell-based writes, the content appears in the submitted command.',
          },
        ],
      },
    ],
  },
  {
    id: 'preview',
    title: 'Result preview',
    fields: [
      {
        label: 'How the preview is built',
        source: 'Generated files → `workspace/dist/`',
        explanation:
          'The framework installs any required dependencies, then builds the generated files with Vite. The Result tab uses `index.html` and the assets in `workspace/dist/` to display the site.',
      },
    ],
  },
];

function GuideLink({ href, children }: { href: string; children: string }) {
  return (
    <a
      href={href}
      target='_blank'
      rel='noopener noreferrer'
      className='underline underline-offset-2 hover:text-blue-700'
    >
      {children}
    </a>
  );
}

function GuideText({ text }: { text: string }) {
  return text.split(/(`[^`]+`)/g).map((part, index) =>
    index % 2 === 0 ? (
      part
    ) : (
      <code
        key={index}
        className='box-decoration-clone rounded-sm bg-zinc-100 px-1 py-px font-mono text-[0.9em] font-medium wrap-anywhere text-zinc-900'
      >
        {part.slice(1, -1)}
      </code>
    ),
  );
}

function GuideTopicContent({ topic }: { topic: GuideTopic }) {
  return (
    <>
      <GuideExample section={topic.id} />
      <dl className='divide-y divide-zinc-100'>
        {topic.fields.map((field) => (
          <div
            key={field.label}
            className='grid gap-1 px-4 py-2.5 sm:grid-cols-[10rem_minmax(0,1fr)] sm:gap-4 sm:px-4'
          >
            <dt className='text-sm font-medium text-zinc-900'>{field.label}</dt>
            <dd className='min-w-0 text-sm leading-relaxed text-zinc-700'>
              <p className='mb-1 leading-relaxed wrap-anywhere text-zinc-500'>
                <span className='mr-1.5 font-medium'>Source</span>
                <GuideText text={field.source} />
                {field.references?.map((reference) => {
                  const [label, href] = sourceDocs[reference];
                  return (
                    <span key={reference}>
                      {' · '}
                      <GuideLink href={href}>{label}</GuideLink>
                    </span>
                  );
                })}
              </p>
              {typeof field.explanation === 'string' ? (
                <p>
                  <GuideText text={field.explanation} />
                </p>
              ) : (
                field.explanation
              )}
            </dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function EventsTabs({ topics }: { topics: GuideTopic[] }) {
  const [activeId, setActiveId] = useState(topics[0].id);

  useEffect(() => {
    function selectLinkedTopic() {
      const topic = topics.find(({ id }) => window.location.hash === `#guide-${id}`);
      if (!topic) return;
      setActiveId(topic.id);
      document.getElementById('guide-events')?.scrollIntoView();
    }

    selectLinkedTopic();
    window.addEventListener('hashchange', selectLinkedTopic);
    return () => window.removeEventListener('hashchange', selectLinkedTopic);
  }, [topics]);

  function selectTab(id: GuideSectionId) {
    setActiveId(id);
    window.history.replaceState(window.history.state, '', `#guide-${id}`);
  }

  function onTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const index = topics.findIndex(({ id }) => id === activeId);
    const nextIndex =
      event.key === 'ArrowRight'
        ? (index + 1) % topics.length
        : event.key === 'ArrowLeft'
          ? (index + topics.length - 1) % topics.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? topics.length - 1
              : null;
    if (nextIndex === null) return;
    event.preventDefault();
    selectTab(topics[nextIndex].id);
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIndex]?.focus();
  }

  return (
    <>
      <div
        role='tablist'
        aria-labelledby='guide-heading-events'
        onKeyDown={onTabKeyDown}
        className='flex flex-wrap gap-x-4 border-b border-zinc-200 px-4 sm:px-5'
      >
        {topics.map(({ id, title }) => (
          <button
            key={id}
            id={`guide-tab-${id}`}
            type='button'
            role='tab'
            aria-selected={activeId === id}
            aria-controls={`guide-${id}`}
            tabIndex={activeId === id ? 0 : -1}
            onClick={() => selectTab(id)}
            className='cursor-pointer border-b-2 border-transparent px-1 py-2.5 text-left text-sm text-zinc-600 hover:text-zinc-900 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-zinc-500 aria-selected:border-zinc-900 aria-selected:font-medium aria-selected:text-zinc-900'
          >
            {title}
          </button>
        ))}
      </div>
      {topics.map((topic) => (
        <div
          key={topic.id}
          id={`guide-${topic.id}`}
          role='tabpanel'
          aria-labelledby={`guide-tab-${topic.id}`}
          hidden={activeId !== topic.id}
          tabIndex={0}
          className='focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-zinc-500'
        >
          <GuideTopicContent topic={topic} />
        </div>
      ))}
    </>
  );
}

export function ViewerGuide() {
  const articleRef = useRef<HTMLElement>(null);
  const [activeSection, setActiveSection] = useState<GuideSection['id']>(sections[0].id);

  useEffect(() => {
    const article = articleRef.current;
    if (!article) return;
    const sectionElements = sections.map((section) => ({
      id: section.id,
      element: article.querySelector<HTMLElement>(`#guide-${section.id}`),
    }));
    let frame = 0;

    function updateActiveSection() {
      frame = 0;
      let current = sections[0].id;
      for (const section of sectionElements) {
        if (section.element && section.element.getBoundingClientRect().top <= 32) {
          current = section.id;
        }
      }
      if (window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1) {
        current = sections[sections.length - 1].id;
      }
      setActiveSection(current);
    }

    function scheduleUpdate() {
      if (!frame) frame = window.requestAnimationFrame(updateActiveSection);
    }

    scheduleUpdate();
    window.addEventListener('scroll', scheduleUpdate, { passive: true });
    window.addEventListener('resize', scheduleUpdate);
    const observer = new ResizeObserver(scheduleUpdate);
    observer.observe(article);

    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('scroll', scheduleUpdate);
      window.removeEventListener('resize', scheduleUpdate);
      observer.disconnect();
    };
  }, []);

  return (
    <article ref={articleRef} id='guide' className='px-4 py-4 sm:px-6'>
      <div className='grid items-start gap-3 lg:grid-cols-[12rem_minmax(0,1fr)]'>
        <nav
          aria-label='On this page'
          className='rounded-lg border border-zinc-200 bg-white p-2 lg:sticky lg:top-4'
        >
          <header className='px-2 pb-2'>
            <h1 className='text-sm font-semibold text-zinc-00'>Field guide</h1>
          </header>
          <ul className='grid gap-0.5 sm:grid-cols-2 lg:grid-cols-1'>
            {sections.map((section) => (
              <li key={section.id}>
                <a
                  href={`#guide-${section.id}`}
                  aria-current={activeSection === section.id ? 'location' : undefined}
                  className={`block rounded px-2 py-1 text-sm focus-visible:outline-2 focus-visible:outline-zinc-500 ${
                    activeSection === section.id
                      ? 'bg-zinc-100 font-medium text-zinc-900'
                      : 'text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900'
                  }`}
                >
                  {section.title}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <div className='min-w-0 space-y-3'>
          {sections.map((section) => (
            <section
              key={section.id}
              id={`guide-${section.id}`}
              aria-labelledby={`guide-heading-${section.id}`}
              className='scroll-mt-4 rounded-xl border border-zinc-200 bg-white'
            >
              <header className='border-b border-zinc-200 px-4 py-2 sm:px-5'>
                <h2 id={`guide-heading-${section.id}`} className='font-semibold text-zinc-900'>
                  {section.title}
                </h2>
              </header>
              {'topics' in section ? (
                <EventsTabs topics={section.topics} />
              ) : (
                <GuideTopicContent topic={section} />
              )}
            </section>
          ))}
        </div>
      </div>
    </article>
  );
}
