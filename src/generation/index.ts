import { directGenerator } from './direct.ts';
import { agentGenerator } from './agent.ts';
import type { Generator } from './types.ts';

const registry = new Map<string, Generator>([
  [directGenerator.id, directGenerator],
  ['openhands', agentGenerator('openhands')],
  ['claude-code', agentGenerator('claude-code')],
]);
export function getGenerator(id: string): Generator {
  const generator = registry.get(id);
  if (!generator)
    throw new Error(
      `Unimplemented backend: ${id}; second Agent framework must be explicitly selected and provide an adapter`,
    );
  return generator;
}
export function generators() {
  return [...registry.values()].map(({ id, version }) => ({ id, version }));
}
