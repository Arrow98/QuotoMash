import { createQuotaMeshApp } from './app.ts';
import { loadConfig } from './config.ts';

const config = loadConfig();
const app = createQuotaMeshApp(config);

await app.start();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  process.stdout.write(`Received ${signal}, flushing usage buffer...\n`);
  await app.stop();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
