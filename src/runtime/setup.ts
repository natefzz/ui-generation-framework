import { command } from './process.ts';
import { loadRuntimeSettings } from './environment.ts';
import { ROOT } from '../paths.ts';

export async function buildImages(onLine: (line: string) => void) {
  const settings = await loadRuntimeSettings();
  for (const [target, image] of [
    ['validation', settings.validationImage],
    ['agent', settings.agentImage],
    ['claude', settings.claudeImage!],
  ]) {
    const result = await command(
      'docker',
      ['build', '-f', 'docker/Dockerfile', '--target', target, '-t', image, '.'],
      {
        cwd: ROOT,
        timeoutMs: 3_600_000,
        onLine,
      },
    );
    if (result.code !== 0) throw new Error(`Docker ${target} image build failed`);
  }
}
