// Local demo: mock OpenAI + copilot-app + media-receiver + a dev page hosting the widget,
// then a simulated Webex call. Open http://localhost:5555 and watch the widget.
//   npm run build && npm run demo

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startMockOpenAI } from './mock-openai.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const mock = await startMockOpenAI(9300);
const procs = [];
const start = (name, args, env) => {
  const p = spawn(process.execPath, args, { cwd: repo, env: { ...process.env, NODE_ENV: 'development', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', (d) => process.stdout.write(d.toString().split('\n').filter(Boolean).map((l) => `[${name}] ${l}\n`).join('')));
  p.stderr.on('data', (d) => process.stderr.write(`[${name}] ${d}`));
  procs.push(p);
  return p;
};

start('copilot-app', ['apps/copilot-app/dist/src/index.js'], {
  PORT: '10000', INGEST_SHARED_SECRET: 'demo-secret', AGENT_AUTH_MODE: 'insecure-dev',
  ALLOWED_WIDGET_ORIGINS: 'http://localhost:5555', OPENAI_API_KEY: 'sk-mock', OPENAI_BASE_URL: `http://localhost:${mock.port}/v1`,
});
await new Promise((r) => setTimeout(r, 800));
start('media-receiver', ['--tls-min-v1.3', 'apps/media-receiver/dist/index.js'], {
  PORT: '8080', DEV_INSECURE_AUTH: 'true', OPENAI_API_KEY: 'sk-mock',
  OPENAI_REALTIME_URL: `ws://localhost:${mock.port}/v1/realtime?intent=transcription`,
  COPILOT_INGEST_URL: 'ws://localhost:10000/ingest', INGEST_SHARED_SECRET: 'demo-secret',
});

const page = readFileSync(new URL('../apps/widget/dev/index.html', import.meta.url));
createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end(page)).listen(5555);
console.log('\nOpen http://localhost:5555 — a simulated call starts in 5 seconds.\n');

setTimeout(() => start('webex-sim', ['test/simulate-webex.mjs', '--target', 'localhost:8080', '--conversation', 'demo-call-1', '--seconds', String(process.env.DEMO_SECONDS ?? 8)]), 5000);

process.on('SIGINT', () => { procs.forEach((p) => p.kill('SIGTERM')); mock.close(); process.exit(0); });
