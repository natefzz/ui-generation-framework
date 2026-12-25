import { useEffect, useRef, useState, type ReactElement } from 'react';
import { GuideExample, type GuideSectionId } from './GuideExamples';
import { RunResultValue } from './Timeline';

const sourceDocs = {
  claudeMessages: [
    'Claude Code messages',
    'https://code.claude.com/docs/en/agent-sdk/agent-loop#message-types',
  ],
  claudeLogs: ['Claude Code streaming output', 'https://code.claude.com/docs/en/headless#stream-responses'],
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
  claudeStreaming: [
    'Claude API streaming',
    'https://platform.claude.com/docs/en/build-with-claude/streaming',
  ],
  openHandsEvents: ['OpenHands events', 'https://docs.openhands.dev/sdk/arch/events#llm-convertible-events'],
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
  openHandsLogs: [
    'OpenHands conversation records',
    'https://docs.openhands.dev/sdk/arch/conversation#core-responsibilities',
  ],
} as const;

type Field = {
  label: string;
  source: string;
  references?: (keyof typeof sourceDocs)[];
  explanation: string | ReactElement;
};

type GuideSection = {
  id: GuideSectionId;
  title: string;
  fields: Field[];
};

const sections: GuideSection[] = [
  {
    id: 'run',
    title: 'Run overview',
    fields: [
      {
        label: 'Result',
        source:
          'Claude Code `ClaudeRawEvent` with `type: "result"` → `is_error`, `subtype` · OpenHands `ConversationErrorEvent` → `code`',
        explanation: (
          <div className='space-y-1.5'>
            <p>The outcome of the entire run as recorded by the agent framework.</p>
            <ul className='list-disc space-y-1.5 pl-5'>
              <li>
                <GuideLink href='https://code.claude.com/docs/en/agent-sdk/agent-loop#handle-the-result'>
                  Claude Code
                </GuideLink>
                . <GuideText text={'When `is_error` is `false`, the result is '} />
                <RunResultValue outcome='Success' />.
                <GuideText text={' When `is_error` is `true`, the result is '} />
                <RunResultValue outcome='Error' />
                <GuideText
                  text={
                    ', with the recorded `subtype` in parentheses if the value is other than `success`, such as `error_max_turns`.'
                  }
                />
              </li>
              <li>
                <GuideLink href='https://docs.openhands.dev/sdk/arch/events#error-events-agent-vs-conversation'>
                  OpenHands
                </GuideLink>
                . <GuideText text={'If the log contains a `ConversationErrorEvent`, the result is '} />
                <RunResultValue outcome='Error' />
                <GuideText
                  text={
                    ', with the recorded `code` in parentheses when available, such as `LLMTimeoutError`. Otherwise, the result is '
                  }
                />
                <RunResultValue outcome='Success' />.
              </li>
            </ul>
          </div>
        ),
      },
      {
        label: 'Responses',
        source:
          'Claude Code `ClaudeRawEvent` with `type: assistant` → `message.id`, `uuid` · OpenHands `ModelResponseEvent`',
        explanation: (
          <div className='space-y-1.5'>
            <p>
              The number of model replies recorded during the run. A single reply can produce several tool
              calls.
            </p>
            <ul className='list-disc space-y-1.5 pl-5'>
              <li>
                <GuideLink href='https://code.claude.com/docs/en/agent-sdk/agent-loop#message-types'>
                  Claude Code
                </GuideLink>
                .{' '}
                <GuideText
                  text={
                    'Each top-level assistant message counts once, using `message.id` or `uuid` if the ID is missing. The count excludes subagent messages marked with `parent_tool_use_id` and CLI notices marked with `message.model` set to `<synthetic>`.'
                  }
                />
              </li>
              <li>
                <GuideLink href='https://docs.openhands.dev/sdk/api-reference/openhands.sdk.llm#class-llmresponse'>
                  OpenHands
                </GuideLink>
                . <GuideText text={'Each `ModelResponseEvent` counts as one response.'} />
              </li>
            </ul>
          </div>
        ),
      },
      {
        label: 'Batches',
        source:
          'Claude Code assistant `message.id`, `tool_use.id`, and `ActionEvent.tool_call_id` · OpenHands `AgentIterationEvent.iterationNumber` or `iteration`, and `ActionEvent`',
        explanation: (
          <div className='space-y-1.5'>
            <p>Counts groups of two or more tool calls issued in the same model response.</p>
            <ul className='list-disc space-y-1.5 pl-5'>
              <li>
                <GuideLink href='https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls'>
                  Claude Code
                </GuideLink>
                .{' '}
                <GuideText
                  text={
                    'Matching `tool_use.id` to `ActionEvent.tool_call_id` links each call to the assistant message that requested it.'
                  }
                />
              </li>
              <li>
                <GuideLink href='https://docs.openhands.dev/sdk/arch/events#llm-convertible-events'>
                  OpenHands
                </GuideLink>
                .{' '}
                <GuideText
                  text={
                    'Calls are grouped by the turn recorded in `AgentIterationEvent.iterationNumber` or `AgentIterationEvent.iteration`.'
                  }
                />
              </li>
            </ul>
          </div>
        ),
      },
      {
        label: 'Input / output tokens',
        source:
          '`ModelResponseEvent` / `ModelErrorEvent` → `usage.prompt_tokens` / `usage.input_tokens` and `usage.completion_tokens` / `usage.output_tokens`',
        explanation: (
          <div className='space-y-1.5'>
            <p>Input counts tokens supplied to the model. Output counts tokens generated by the model.</p>
            <ul className='list-disc space-y-1.5 pl-5'>
              <li>
                <GuideLink href='https://platform.claude.com/docs/en/api/messages/create'>
                  Claude Code
                </GuideLink>
                .{' '}
                <GuideText
                  text={
                    'For Anthropic-format responses, the runner records `output_tokens` as `completion_tokens`. It calculates `prompt_tokens` by adding `input_tokens`, `cache_read_input_tokens`, and `cache_creation_input_tokens`. See '
                  }
                />
                <GuideLink href='https://platform.claude.com/docs/en/build-with-claude/prompt-caching#tracking-cache-performance'>
                  prompt caching
                </GuideLink>
                .
              </li>
              <li>
                <GuideLink href='https://docs.openhands.dev/sdk/api-reference/openhands.sdk.llm#class-llmresponse'>
                  OpenHands
                </GuideLink>
                .{' '}
                <GuideText
                  text={
                    'The runner copies `raw_response.usage` from the SDK. The recorded `prompt_tokens` and `completion_tokens` give the input and output counts. If present, `prompt_tokens_details.cached_tokens` gives the cached portion of `prompt_tokens`.'
                  }
                />
              </li>
            </ul>
            <p>
              <GuideText
                text={
                  'Each total sums the reported usage across requests. The input total uses `prompt_tokens`, falling back to `input_tokens`. The output total uses `completion_tokens`, falling back to `output_tokens`. Context sent in multiple requests can count each time. A dash means no count is available. Incomplete usage indicates that one or more requests lack an input or output count.'
                }
              />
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
        explanation:
          'Elapsed time covered by the log, including gaps between model requests and tool calls. The first and last recorded events define the measurement boundaries.',
      },
      {
        label: 'Model response time',
        source: '`ModelResponseEvent` / `ModelErrorEvent` → `elapsedMs` or request start and end timestamps',
        references: ['claudeStreaming', 'openHandsResponses'],
        explanation:
          'Adds the elapsed time from sending each model request to receiving its response or error. Each duration comes from `elapsedMs` or, when unavailable, from the recorded start and end timestamps.',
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
        source: 'Calculated model or tool duration ÷ elapsed time from recorded `timestamp` values',
        explanation: (
          <div className='space-y-1.5'>
            <p>Model response time and Tool time are each divided by Total, the elapsed time of the run.</p>
            <ul className='list-disc space-y-1.5 pl-5'>
              <li>
                Below 100%. Total includes time before the first request and gaps between a tool result and
                the next request. These intervals contribute to neither duration. Missing request durations
                also reduce the recorded share.
              </li>
              <li>
                Above 100%. If a tool call overlaps a model request, that interval contributes to both
                durations and counts once in Total. Overlapping model requests can also count the same time
                more than once. The sum exceeds 100% when the repeated time outweighs the uncovered time.
              </li>
            </ul>
          </div>
        ),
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
          'Shell tools are orange, file tools are blue, and browser tools are grouped under the purple `browser_*` label. Each percentage is the displayed count divided by Tool calls.',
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
        label: 'Operation counts',
        source:
          'OpenHands `action.command` and `tool_name` · Claude Code `tool_use.input.command` and `tool_use.name`',
        explanation:
          'Hover over a tool group or focus it with the keyboard to see operation counts. The breakdown counts file editor operations, browser tool names, and shell commands found in the submitted input.',
      },
      {
        label: 'Command badges',
        source: 'OpenHands `action.command` · Claude Code `tool_use.input.command`',
        explanation:
          'Badges identify the main operations in the call. The operation counts can also include helper commands and pipeline filters.',
      },
    ],
  },
  {
    id: 'timeline',
    title: 'Events and batches',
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
        source: 'Within the batch, each `ActionEvent.timestamp` and its matching result or error `timestamp`',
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
        source: '`ModelRequestEvent.startedAt` or `timestamp`',
        explanation:
          'The elapsed time from the start of the run to the first model request. A dash means the request start time is unavailable.',
      },
      {
        label: 'Input tokens',
        source: '`ModelResponseEvent` / `ModelErrorEvent` → `usage.prompt_tokens` or `usage.input_tokens`',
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
          'Settings reported by the runner for the entire run. Request configuration records the settings of the first model request.',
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
        label: 'Tool, kind, and status',
        source:
          'Claude Code `tool_use.name` and `tool_result.is_error` · OpenHands `ActionEvent.tool_name`, `action.kind`, and tool result or error records',
        references: ['claudeToolCalls', 'openHandsErrors'],
        explanation:
          'The header identifies the tool and, when available, the operation and action kind. A call with no recorded result shows `running`. A failure or rejection shows `error`. Other completed calls show `ok`.',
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
          'The submitted shell command appears in the event row. For failed shell calls, the detail panel also shows the command in its own block.',
      },
      {
        label: 'Observation',
        source: 'OpenHands `ObservationEvent` → `observation.content[].text` or the recorded `observation`',
        explanation: (
          <p>
            <GuideLink href='https://docs.openhands.dev/sdk/arch/events#llm-convertible-events'>
              OpenHands
            </GuideLink>
            . Shows the text or structured output returned by the tool. A terminal result can include the
            echoed command.
          </p>
        ),
      },
      {
        label: 'Tool result',
        source: 'Claude Code user `message.content[]` block with `type: "tool_result"` → `content`',
        explanation: (
          <p>
            <GuideLink href='https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls'>
              Claude Code
            </GuideLink>
            .{' '}
            <GuideText
              text={
                'Shows the content returned by the tool. The result’s `tool_use_id` links it to the original call.'
              }
            />
          </p>
        ),
      },
      {
        label: 'Reasoning and Thought',
        source:
          'OpenHands `ActionEvent.reasoning_content` and `thought[].text` · text replies from `MessageEvent.llm_message`',
        references: ['openHandsEvents'],
        explanation:
          'Reasoning contains the recorded model reasoning. Thought contains text that accompanies an action, or the text of a message or notice. Empty blocks are omitted.',
      },
      {
        label: 'Thinking and Text',
        source:
          'Claude Code assistant `message.content[]` → `thinking`, `redacted_thinking`, and `text` blocks',
        explanation: (
          <div className='space-y-1.5'>
            <p>
              <GuideLink href='https://platform.claude.com/docs/en/build-with-claude/extended-thinking'>
                Claude Code
              </GuideLink>
              . Thinking shows the recorded reasoning, and Text shows the assistant’s reply. For a response
              with multiple tool calls, both appear on the first call.
            </p>
            <p>
              <GuideText
                text={
                  'A signature-only notice means the log contains a `signature` without thinking text. A redacted notice corresponds to a `redacted_thinking` block. An unavailable notice means the thinking block contains neither text nor a signature.'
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
  {
    id: 'preview',
    title: 'Result preview',
    fields: [
      {
        label: 'Live preview',
        source: 'Original run → `workspace/dist/index.html`',
        explanation: 'Displays the site built for the run. Select Open in new tab to view it separately.',
      },
      {
        label: 'Screenshot',
        source: 'Original run → `home-desktop.png`',
        explanation: 'Shows the saved desktop screenshot if the run has no built site.',
      },
      {
        label: 'Preview status',
        source: '`result.json` → `runId`, or the original log’s run directory · local preview API',
        explanation:
          'The preview is unavailable when the run cannot be found or has no built site or screenshot. If the preview request fails, select Retry to request it again.',
      },
    ],
  },
  {
    id: 'logs',
    title: 'Logs and source',
    fields: [
      {
        label: 'Logs, model, and framework',
        source:
          '`agent-events.jsonl` → first `timestamp` · `result.json` → `taskId`, `runId`, `model`, `backend`',
        explanation:
          'The sidebar lists runs from newest to oldest and shows the model and framework when recorded. The status dot indicates the outcome. The browser remembers the selected log and event.',
      },
      {
        label: 'Source',
        source: 'Original `agent-events.jsonl` path',
        references: ['claudeLogs', 'openHandsLogs'],
        explanation:
          'The path to the log used to build the trace. Each JSONL record contains an `eventType` and its `event` payload. The runner writes model timing and usage to the same file.',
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

export function ViewerGuide() {
  const articleRef = useRef<HTMLElement>(null);
  const [activeSection, setActiveSection] = useState<GuideSectionId>(sections[0].id);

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
              <GuideExample section={section.id} />
              <dl className='divide-y divide-zinc-100'>
                {section.fields.map((field) => (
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
            </section>
          ))}
        </div>
      </div>
    </article>
  );
}
