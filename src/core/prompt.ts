import { readFileSync } from 'node:fs';

export type Framework = 'vanilla' | 'react';
export type Backend = 'direct' | 'openhands' | 'claude-code';

const DIRECT_OUTPUT =
  'Output format: for each file, first write a line "### FILE: relative/path", then starting on the next line wrap the complete file contents in a Markdown code block with a language tag. You may submit multiple files. Output only FILE code blocks, with no explanatory text.\n\nExample:\n### FILE: src/styles.css\n```css\nbody { margin: 0; }\n```';
const AGENT_OUTPUT = `This is a preconfigured ${'{{FRAMEWORK}}'} project template inside a Docker container; the framework, fixed entry files, dependency versions, and build command are described above. Base dependencies are installed in the container at /opt/bench/node_modules and resolve from the current working directory; package.json declares pinned versions, so the absence of node_modules in the current directory is expected.

Start creating or editing page files right away; do not survey the environment or verify the toolchain first. Do not run pwd, ls, or find, inspect package.json or the build configuration, check Node/npm versions, look for node_modules, or try to install base dependencies just to learn about the project or confirm dependencies. Only if the first npm run build fails with an error that clearly points to a missing or unresolvable dependency should you inspect dependency resolution and the environment for that error; fix any other error directly in the page code. Do not install base dependencies because node_modules is missing from the working directory.

Edit files directly in the current working directory using your tools. When you are done, run npm run build, review the errors, and fix them until the build succeeds or the execution budget runs out. If you need extra dependencies, write them to benchmark.dependencies.json and run node --import=tsx .benchmark-install.mjs; do not modify package.json directly. Do not modify the fixed template files or .benchmark-install.mjs. Implement only the front-end project, and do not read tasks, configuration, or evaluation results outside the working directory. Finish with a brief summary of what you did; the actual files are the deliverable.`;

export interface Task {
  id: string;
  language: string;
  spec: string;
}

export interface Message {
  role: 'system' | 'user';
  content: string;
}

const packageManifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  dependencies: Record<string, string>;
};

export const ENVIRONMENT_VERSIONS = Object.freeze({
  vite: packageManifest.dependencies.vite,
  react: packageManifest.dependencies.react,
  reactDom: packageManifest.dependencies['react-dom'],
});

export const FRAMEWORKS: Record<Framework, { required: string; prompt: string }> = Object.freeze({
  vanilla: {
    required: 'index.html',
    prompt:
      'Plain HTML/CSS/JavaScript; the build tool is Vite {{VITE_VERSION}}. You must submit index.html; you may add other HTML pages, code under src/, and text assets under public/.',
  },
  react: {
    required: 'src/App.jsx',
    prompt:
      'React {{REACT_VERSION}} and React DOM {{REACT_DOM_VERSION}}; the build tool is Vite {{VITE_VERSION}}. You must submit src/App.jsx, which the fixed entry src/main.jsx loads; you may add components and styles under src/ and text assets under public/.',
  },
});

function renderPrompt(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (_, key) => {
    if (!(key in values)) throw new Error(`Prompt contains an unknown variable: ${key}`);
    return values[key];
  });
}

export function isFramework(value: string): value is Framework {
  return Object.hasOwn(FRAMEWORKS, value);
}

export function validateTask(task: unknown): Task {
  if (!task || typeof task !== 'object' || Array.isArray(task)) throw new Error('Task must be a JSON object');
  const value = task as Record<string, unknown>;
  if (typeof value.id !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(value.id))
    throw new Error('Task id has an invalid format');
  if (typeof value.spec !== 'string' || !value.spec.trim()) throw new Error('Task spec must not be empty');
  if (
    value.language != null &&
    (typeof value.language !== 'string' || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(value.language))
  )
    throw new Error('Task language must be BCP 47 language code, for example en-US');
  return {
    id: value.id,
    language: typeof value.language === 'string' ? value.language : 'en-US',
    spec: value.spec.trim(),
  };
}

export function createMessages(task: Task, framework: string, backend: Backend = 'direct'): Message[] {
  if (!isFramework(framework)) throw new Error(`Unsupported framework: ${framework}`);
  const contract = FRAMEWORKS[framework];
  const variables = {
    FRAMEWORK: framework,
    LANGUAGE: task.language,
    VITE_VERSION: ENVIRONMENT_VERSIONS.vite,
    REACT_VERSION: ENVIRONMENT_VERSIONS.react,
    REACT_DOM_VERSION: ENVIRONMENT_VERSIONS.reactDom,
  };
  const frameworkContract = renderPrompt(contract.prompt, variables);
  const system = renderPrompt(
    readFileSync(new URL('../../prompts/system.md', import.meta.url), 'utf8').trim(),
    {
      ...variables,
      FRAMEWORK_CONTRACT: frameworkContract,
      OUTPUT_CONTRACT: backend !== 'direct' ? renderPrompt(AGENT_OUTPUT, variables) : DIRECT_OUTPUT,
    },
  );
  return [
    { role: 'system', content: system },
    { role: 'user', content: task.spec },
  ];
}
