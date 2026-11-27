// End-to-end: fake Webex (gRPC) -> media-receiver -> mock OpenAI transcription -> copilot-app
// -> mock OpenAI Responses -> widget WebSocket client. Run: npm run build && npm run e2e

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { startMockOpenAI } from './mock-openai.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const children = [];

function run(name, args, env) {
  const child = spawn(process.execPath, args, { cwd: repo, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = [];
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (d) => {
      for (const line of d.toString().split('\n').filter(Boolean)) {
        lines.push(line);
        if (process.env.E2E_VERBOSE) console.log(`[${name}] ${line}`);
      }
    });
  }
  children.push(child);
  return { child, lines, waitFor: (re, ms = 10000) => waitFor(lines, re, ms, name) };
}

async function waitFor(lines, re, ms, name) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (lines.some((l) => re.test(l))) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`${name}: timed out waiting for ${re}\n${lines.slice(-20).join('\n')}`);
}

test('audio flows from Webex Media Forking to the agent widget', { timeout: 60_000 }, async (t) => {
  t.after(() => children.forEach((c) => c.kill('SIGTERM')));
  const mock = await startMockOpenAI();
  t.after(() => mock.close());

  const appPort = 19000 + Math.floor(Math.random() * 500);
  const rxPort = appPort + 600;
  const conversation = `e2e-${Date.now()}`;

  const app = run('copilot-app', ['apps/copilot-app/dist/src/index.js'], {
    PORT: String(appPort),
    INGEST_SHARED_SECRET: 'test-secret',
    AGENT_AUTH_MODE: 'insecure-dev',
    ALLOWED_WIDGET_ORIGINS: 'http://localhost:5555',
    OPENAI_API_KEY: 'sk-test',
    OPENAI_BASE_URL: `http://localhost:${mock.port}/v1`,
    NODE_ENV: 'test',
  });
  await app.waitFor(/copilot_app_started/);

  const rx = run('media-receiver', ['--tls-min-v1.3', 'apps/media-receiver/dist/index.js'], {
    PORT: String(rxPort),
    DEV_INSECURE_AUTH: 'true',
    OPENAI_API_KEY: 'sk-test',
    OPENAI_REALTIME_URL: `ws://localhost:${mock.port}/v1/realtime?intent=transcription`,
    COPILOT_INGEST_URL: `ws://localhost:${appPort}/ingest`,
    INGEST_SHARED_SECRET: 'test-secret',
    NODE_ENV: 'test',
  });
  await rx.waitFor(/receiver_started/);
  await rx.waitFor(/copilot_link_connected/);

  // A widget from a non-allowlisted origin is refused.
  await assert.rejects(
    new Promise((resolve, reject) => {
      const bad = new WebSocket(`ws://localhost:${appPort}/agent`, { headers: { Origin: 'https://evil.example' } });
      bad.on('open', resolve);
      bad.on('error', reject);
    }),
  );

  // The widget (as Agent Desktop would) connects, authenticates and subscribes before audio starts.
  const events = [];
  const widget = new WebSocket(`ws://localhost:${appPort}/agent`, { headers: { Origin: 'http://localhost:5555' } });
  await new Promise((r) => widget.on('open', r));
  widget.on('message', (raw) => events.push(JSON.parse(raw.toString())));
  widget.send(JSON.stringify({ type: 'auth', token: 'dev-token-123456' }));
  await waitForEvent(events, (e) => e.type === 'ready');
  widget.send(JSON.stringify({ type: 'subscribe', interactionId: conversation, queueName: 'Support' }));
  await waitForEvent(events, (e) => e.type === 'snapshot');

  const sim = run('simulator', ['test/simulate-webex.mjs', '--target', `localhost:${rxPort}`, '--conversation', conversation, '--seconds', '4']);
  await sim.waitFor(/"event":"health","status":"SERVING"/);

  await waitForEvent(events, (e) => e.type === 'insight', 20_000);
  await waitForEvent(events, (e) => e.type === 'summary', 30_000);
  await sim.waitFor(/stream_end/, 10_000);

  const utterances = events.filter((e) => e.type === 'utterance').map((e) => e.utterance);
  const insight = events.find((e) => e.type === 'insight').insight;
  const summary = events.find((e) => e.type === 'summary').summary;

  assert.ok(utterances.some((u) => u.role === 'CALLER'), 'caller utterance delivered');
  assert.ok(utterances.some((u) => u.role === 'AGENT'), 'agent utterance delivered');
  assert.ok(events.some((e) => e.type === 'partial'), 'partial transcript deltas delivered');
  assert.equal(insight.data.escalationRisk, 'high');
  assert.equal(summary.resolution, 'escalated');
  assert.ok(events.some((e) => e.type === 'status' && e.status === 'ended'), 'call end detected');

  // Receiver -> OpenAI: G.711 passed straight through, one session per leg, API key sent.
  assert.equal(mock.stats.sessions.length, 2);
  assert.ok(mock.stats.sessions.every((s) => s.format === 'audio/pcmu' && s.auth === 'Bearer sk-test'));
  assert.ok(mock.stats.audioBytes.CALLER >= 24000 && mock.stats.audioBytes.AGENT >= 24000, 'audio relayed for both legs');

  // App -> OpenAI: profile instructions and transcript in the prompt.
  const first = mock.stats.responses.find((r) => r.name === 'live_insight');
  assert.match(first.input, /CALLER: Hi, I've been waiting three weeks/);
  assert.match(first.input, /KB-101/);

  // Each gRPC stream got exactly one final SUCCESS acknowledgment.
  assert.equal(sim.lines.filter((l) => /"status_message":"SUCCESS"/.test(l)).length, 2);
  widget.close();
});

test('receiver rejects streams when JWS auth is not configured', { timeout: 20_000 }, async (t) => {
  t.after(() => children.forEach((c) => c.kill('SIGTERM')));
  const rxPort = 21000 + Math.floor(Math.random() * 500);
  const rx = run('media-receiver-noauth', ['apps/media-receiver/dist/index.js'], { PORT: String(rxPort), NODE_ENV: 'test' });
  await rx.waitFor(/receiver_started/);
  const sim = run('simulator', ['test/simulate-webex.mjs', '--target', `localhost:${rxPort}`, '--seconds', '1']);
  await sim.waitFor(/stream_error.*"code":16/); // 16 = UNAUTHENTICATED
});

async function waitForEvent(events, pred, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const found = events.find(pred);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for widget event. Got: ${events.map((e) => e.type).join(', ')}`);
}
