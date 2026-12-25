import { buildImages } from '../runtime/setup.ts';
import { resolveEnvironment, checkOpenHands } from '../runtime/environment.ts';

switch (process.argv[2]) {
  case 'build':
    await buildImages(console.log);
    break;
  case 'check':
    console.log(JSON.stringify(await resolveEnvironment(['openhands', 'claude-code']), null, 2));
    break;
  case 'check:openhands':
    console.log(await checkOpenHands());
    break;
  default:
    throw new Error('Usage: bun run setup:docker; bun run check:runtime; bun run check:openhands');
}
