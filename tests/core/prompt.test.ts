import test from 'node:test';
import assert from 'node:assert/strict';
import { ENVIRONMENT_VERSIONS, createMessages, validateTask } from '../../src/core/prompt.ts';
import { readFile } from 'node:fs/promises';

test('prompt specifies framework and build versions, and keeps the task text unchanged', () => {
  const task = validateTask({ id: 'version-demo', spec: 'Build a task page' });
  const vanilla = createMessages(task, 'vanilla');
  const react = createMessages(task, 'react');
  assert.equal(vanilla[1].content, react[1].content);
  assert.equal(react[1].content, task.spec);
  assert.equal(task.language, 'en-US');
  assert.match(vanilla[0].content, /The UI language is en-US/);
  const english = createMessages(
    validateTask({ id: 'en-demo', language: 'fr-FR', spec: 'Build a page' }),
    'react',
    'openhands',
  )[0].content;
  assert.match(english, /The UI language is fr-FR/);
  assert.doesNotMatch(english, /The UI language is en-US/);
  assert.match(vanilla[0].content, new RegExp(`Vite ${ENVIRONMENT_VERSIONS.vite.replaceAll('.', '\\.')}`));
  assert.match(react[0].content, new RegExp(`React ${ENVIRONMENT_VERSIONS.react.replaceAll('.', '\\.')}`));
});

test('Both frameworks share common System rules', () => {
  const task = validateTask({ id: 'shared-rules', spec: 'Build a task page' });
  const paragraphs = (framework: string) =>
    createMessages(task, framework)[0]
      .content.replace(`in a ${framework} project`, 'in a {framework} project')
      .split('\n\n')
      .filter(
        (paragraph) => !paragraph.startsWith('Plain HTML/CSS/JavaScript;') && !paragraph.startsWith('React '),
      );
  assert.deepEqual(paragraphs('vanilla'), paragraphs('react'));
});

test('three backend in prompt have no unresolved placeholders, fixed templates declare exact framework versions', async () => {
  const task = validateTask({ id: 'contracts', spec: 'Build a page' });
  for (const backend of ['direct', 'openhands', 'claude-code'] as const)
    for (const framework of ['react', 'vanilla']) {
      assert.doesNotMatch(createMessages(task, framework, backend)[0].content, /\{\{[A-Z_]+\}\}/);
      const template = JSON.parse(
        await readFile(new URL(`../../templates/${framework}/package.json`, import.meta.url), 'utf8'),
      );
      assert.equal(template.dependencies.vite, ENVIRONMENT_VERSIONS.vite);
      if (framework === 'react') assert.equal(template.dependencies.react, ENVIRONMENT_VERSIONS.react);
    }
});
