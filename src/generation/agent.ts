import { runAgent } from './agentRunner.ts';
import { collectWorkspace } from '../validation/output.ts';
import { GenerationError, type Generator } from './types.ts';

export function agentGenerator(backend: 'openhands' | 'claude-code'): Generator {
  return {
    id: backend,
    version: backend === 'openhands' ? '1.59.0' : '2.1.187',
    async generate(context) {
      const generated = await runAgent({
        outputDir: context.outputDir,
        framework: context.framework,
        messages: context.messages,
        modelEntry: context.model!,
        options: context.budget,
        environment: context.environment,
        runtime: context.runtime,
        events: context.events,
        backend,
      });
      const summary = generated.summary;
      if (['error', 'timeout'].includes(summary.stopReason))
        throw new GenerationError(
          summary.error ?? 'Agent execution failed',
          summary.stopReason === 'timeout' ? 'agent_timeout' : 'agent_error',
          summary.stopReason,
          undefined,
          summary,
        );
      try {
        const files = await collectWorkspace(
          generated.workspace,
          context.framework,
          generated.helper,
          joinTemplate(context.outputDir),
        );
        return { files, agent: summary, stopReason: summary.stopReason };
      } catch (error) {
        throw new GenerationError(String(error), 'format_error', summary.stopReason, undefined, summary);
      }
    },
  };
}

function joinTemplate(outputDir: string) {
  return outputDir + '/input/template';
}
