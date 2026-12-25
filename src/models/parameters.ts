import type { ModelProtocol } from './types.ts';
export function providerExtraBody(protocol?: ModelProtocol, extraBody?: Record<string, unknown>) {
  if (protocol !== 'anthropic' || typeof extraBody?.reasoning_effort !== 'string') return extraBody;
  const { reasoning_effort: effort, output_config, ...other } = extraBody;
  const outputConfig =
    output_config && typeof output_config === 'object' && !Array.isArray(output_config) ? output_config : {};
  return { ...other, output_config: { ...outputConfig, effort } };
}
