import type { ExecutionEnvironment } from '../../src/runtime/environment.ts';

export const environment = {
  settings: {
    validationImage: 'fixture-validation:1',
    agentImage: 'fixture-agent:1',
    cpus: 2,
    memoryMb: 4096,
    startupTimeoutMs: 120000,
    generationNetwork: 'public',
    validationNetwork: 'public',
  },
  validationImage: { reference: 'fixture-validation:1', id: 'sha256:fixture', platform: 'linux/arm64' },
  agentImage: { reference: 'fixture-agent:1', id: 'sha256:fixture-agent', platform: 'linux/arm64' },
} satisfies ExecutionEnvironment;
