import type { AddressInfo } from 'node:net';
import { createServer } from 'node:http';

export async function toolModel({
  content = 'export default function App(){return <h1>Agent Docker integration</h1>}\n',
} = {}) {
  const toolNames: string[][] = [];
  let requests = 0;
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
    requests++;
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
    if (names.includes('browser_navigate') && !browsed)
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
    else if (!hasResult && editor)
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
    else if (finish)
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
    const id = 'chatcmpl-' + crypto.randomUUID();
    if (body.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = {
        role: 'assistant',
        content: message.content,
        ...(toolCall ? { tool_calls: [{ index: 0, ...toolCall }] } : {}),
      };
      for (const chunk of [
        {
          id,
          object: 'chat.completion.chunk',
          model: body.model,
          choices: [{ index: 0, delta, finish_reason: null }],
        },
        {
          id,
          object: 'chat.completion.chunk',
          model: body.model,
          choices: [{ index: 0, delta: {}, finish_reason: toolCall ? 'tool_calls' : 'stop' }],
        },
        { id, object: 'chat.completion.chunk', model: body.model, choices: [], usage },
      ])
        response.write('data: ' + JSON.stringify(chunk) + '\n\n');
      response.end('data: [DONE]\n\n');
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          id,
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
  return {
    server,
    toolNames,
    get requests() {
      return requests;
    },
  };
}
