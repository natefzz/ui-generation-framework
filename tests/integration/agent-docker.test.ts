import type { AddressInfo } from 'node:net';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execute } from '../../src/core/run.ts';

test(
  'real OpenHands SDK and Claude Code CLI in Docker invoke tools, then validate in a separate container',
  { skip: process.env.BENCH_AGENT_DOCKER_TESTS !== '1', timeout: 300000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-docker-integration-'));
    let succeeded = false;
    const toolNames: string[][] = [];
    // A real file edit emits its source more than once in a single SDK event.
    // Exercise the >64 KiB record which used to abort Harbor's readline collector.
    const content =
      'export default function App(){return <h1>Agent Docker integration</h1>}\n/*' +
      'Large tool event🙂'.repeat(6000) +
      '*/\n';
    const server = createServer(async (request, response) => {
      if (request.method === 'GET') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end('<h1>Browser fixture</h1>');
        return;
      }
      let input = '';
      for await (const chunk of request) input += chunk;
      const body = JSON.parse(input) as {
        model: string;
        stream?: boolean;
        tools?: { function: { name: string } }[];
        messages?: { role: string; tool_call_id?: string }[];
      };
      const names = body.tools?.map((tool) => tool.function.name) ?? [];
      toolNames.push(names);
      const hasResult = body.messages?.some(
        (message) => message.role === 'tool' && message.tool_call_id === 'call-create-app',
      );
      const browsed = body.messages?.some(
        (message) => message.role === 'tool' && message.tool_call_id === 'call-browser',
      );
      const editor = names.find(
        (name) => name === 'file_editor' || name === 'Write' || name.includes('file_editor'),
      );
      const finish = names.find((name) => name === 'finish');
      let toolCall;
      if (names.includes('browser_navigate') && !browsed) {
        toolCall = {
          id: 'call-browser',
          type: 'function',
          function: {
            name: 'browser_navigate',
            arguments: JSON.stringify({
              url: `http://host.docker.internal:${(server.address() as AddressInfo).port}/page`,
            }),
          },
        };
      } else if (!hasResult && editor) {
        toolCall = {
          id: 'call-create-app',
          type: 'function',
          function: {
            name: editor,
            arguments: JSON.stringify(
              editor === 'Write'
                ? { file_path: '/opt/bench/workspace/src/App.jsx', content }
                : { command: 'create', path: '/opt/bench/workspace/src/App.jsx', file_text: content },
            ),
          },
        };
      } else if (finish)
        toolCall = {
          id: 'call-finish',
          type: 'function',
          function: { name: finish, arguments: JSON.stringify({ message: 'Completed.' }) },
        };
      const usage = { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 };
      const message = {
        role: 'assistant',
        content: toolCall ? null : 'Completed.',
        ...(toolCall ? { tool_calls: [toolCall] } : {}),
      };
      if (body.stream) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        const delta = {
          role: 'assistant',
          content: message.content,
          ...(toolCall ? { tool_calls: [{ index: 0, ...toolCall }] } : {}),
        };
        for (const chunk of [
          {
            id: 'chatcmpl-mock',
            object: 'chat.completion.chunk',
            model: body.model,
            choices: [{ index: 0, delta, finish_reason: null }],
          },
          {
            id: 'chatcmpl-mock',
            object: 'chat.completion.chunk',
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: toolCall ? 'tool_calls' : 'stop' }],
          },
          { id: 'chatcmpl-mock', object: 'chat.completion.chunk', model: body.model, choices: [], usage },
        ])
          response.write('data: ' + JSON.stringify(chunk) + '\n\n');
        response.end('data: [DONE]\n\n');
      } else {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            id: 'chatcmpl-mock',
            object: 'chat.completion',
            created: 1,
            model: body.model,
            choices: [{ index: 0, message, finish_reason: toolCall ? 'tool_calls' : 'stop' }],
            usage,
          }),
        );
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
    try {
      await mkdir(join(root, 'tasks'));
      const taskPath = join(root, 'tasks/mock.json');
      await writeFile(taskPath, JSON.stringify({ id: 'mock', spec: 'Build a simple page' }));
      for (const backend of ['openhands', 'claude-code'] as const) {
        const result = await execute({
          root,
          taskPath,
          framework: 'react',
          backend,
          modelEntry: {
            id: 'mock-model',
            provider: 'fixture',
            settings: {
              model: 'benchmark-mock',
              apiKey: 'agent-integration-secret',
              url: `http://host.docker.internal:${(server.address() as AddressInfo).port}/v1/chat/completions`,
              timeoutMs: 30000,
              maxTokens: 2048,
            },
          },
          agentOptions: { maxIterations: 8, timeoutMs: 120000 },
        });
        const log = await readFile(join(result.outputDir, 'agent.log'), 'utf8').catch(() => '');
        assert.equal(result.status, 'rendered', JSON.stringify(result) + '\n' + log.slice(-6000));
        assert.ok((result.agent?.actionCount ?? 0) >= 1);
        assert.ok((result.agent?.iterationCount ?? 0) >= 1, 'Agent must report SDK iterations or CLI turns');
        if (backend === 'openhands')
          assert.ok(
            toolNames.some((names) => names.includes('browser_navigate')),
            'BrowserToolSet must be available in the ARM64 container',
          );
        assert.ok(!log.includes('agent-integration-secret'));
        assert.match(
          await readFile(join(result.outputDir, 'workspace/src/App.jsx'), 'utf8'),
          /Agent Docker integration/,
        );
        assert.equal(await readFile(join(result.outputDir, 'workspace/src/App.jsx'), 'utf8'), content);
        const events = (await readFile(join(result.outputDir, 'events.jsonl'), 'utf8')).trim().split('\n');
        assert.ok(
          events.some((line) => Buffer.byteLength(line) > 65536),
          'Large tool events must survive transport intact',
        );
        for (const line of events) JSON.parse(line);
      }
      succeeded = true;
    } finally {
      server.close();
      if (succeeded) await rm(root, { recursive: true, force: true });
      else console.error('Agent integration artifacts:', root, 'tool sets:', toolNames);
    }
  },
);
