// Copilot app: HTTP + two WebSocket endpoints.
//   /ingest  receiver -> app   (shared-secret auth, transcript text events)
//   /agent   widget  <-> app   (Webex agent token auth, live insights)
//   /widget/wxcc-copilot.js    the Agent Desktop Web Component bundle

import { createServer, type IncomingMessage } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { timingSafeEqual, createHash } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { loadConfig } from './config.js';
import { ProfileRegistry } from './profiles.js';
import { OpenAIClient } from './openai.js';
import { ConversationHub, type Subscriber } from './conversations.js';
import { AgentAuthenticator, type AgentIdentity } from './agent-auth.js';
import type { IngestEvent, WidgetEvent, WidgetRequest } from './types.js';

const log = (event: Record<string, unknown>) => console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));

const config = loadConfig();
const profiles = new ProfileRegistry(config.profilesDir);
const openai = config.openai.apiKey ? new OpenAIClient(config.openai.apiKey, config.openai.baseUrl) : undefined;
if (!openai) log({ event: 'openai_not_configured', effect: 'transcripts shown, no insights or summaries' });
if (!config.ingestSecret) log({ event: 'ingest_not_configured', effect: 'media receiver connections rejected' });
if (config.agentAuthMode === 'insecure-dev') log({ event: 'WARNING_agent_auth_insecure_dev' });

const hub = new ConversationHub(
  profiles,
  openai,
  { insight: config.openai.insightModel, summary: config.openai.summaryModel, reasoningEffort: config.openai.reasoningEffort },
  log,
);
const auth = new AgentAuthenticator(config.agentAuthMode, config.webexApiBase, config.allowedOrgIds);

const sha = (s: string) => createHash('sha256').update(s).digest();
function bearerMatches(req: IncomingMessage, secret: string | undefined): boolean {
  if (!secret) return false;
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  return timingSafeEqual(sha(token), sha(secret));
}

// ---------- HTTP ----------

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ...hub.stats() }));
    return;
  }
  if (url.pathname === '/widget/wxcc-copilot.js') {
    if (!existsSync(config.widgetBundlePath)) {
      res.writeHead(404).end('Widget bundle not built. Run: npm run build --workspace apps/widget');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(readFileSync(config.widgetBundlePath));
    return;
  }
  if (url.pathname === '/profiles') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(profiles.list().map(({ id, name, description, match }) => ({ id, name, description, match }))));
    return;
  }
  res.writeHead(404).end('Not found');
});

// ---------- WebSockets ----------

const ingestWss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
const agentWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url ?? '/', 'http://localhost');
  if (pathname === '/ingest') {
    if (!bearerMatches(req, config.ingestSecret)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    ingestWss.handleUpgrade(req, socket, head, (ws) => ingestWss.emit('connection', ws, req));
    return;
  }
  if (pathname === '/agent') {
    const origin = req.headers.origin ?? '';
    if (!config.allowedWidgetOrigins.includes(origin)) {
      log({ event: 'agent_origin_rejected', origin });
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    agentWss.handleUpgrade(req, socket, head, (ws) => agentWss.emit('connection', ws, req));
    return;
  }
  socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
});

ingestWss.on('connection', (ws) => {
  log({ event: 'receiver_connected' });
  ws.on('message', (raw) => {
    try {
      hub.ingest(JSON.parse(raw.toString()) as IngestEvent);
    } catch (error) {
      log({ event: 'ingest_bad_message', message: (error as Error).message });
    }
  });
  ws.on('close', () => log({ event: 'receiver_disconnected' }));
});

agentWss.on('connection', (ws) => {
  let identity: AgentIdentity | undefined;
  const subscriber: Subscriber = {
    send: (event: WidgetEvent) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(event)),
  };
  // The widget must authenticate quickly; tokens never travel in the URL.
  const authTimer = setTimeout(() => !identity && ws.close(4001, 'auth timeout'), 10_000);

  let alive = true;
  const heartbeat = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    ws.ping();
  }, 25_000);
  ws.on('pong', () => (alive = true));

  ws.on('message', async (raw) => {
    let msg: WidgetRequest;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.type === 'auth') {
      try {
        identity = await auth.verify(msg.token);
        clearTimeout(authTimer);
        subscriber.send({ type: 'ready', agent: { name: identity.name } });
      } catch (error) {
        subscriber.send({ type: 'error', message: (error as Error).message });
        ws.close(4003, 'unauthorized');
      }
      return;
    }
    if (!identity) {
      subscriber.send({ type: 'error', message: 'Authenticate first' });
      return;
    }
    if (typeof msg.interactionId !== 'string' || !msg.interactionId || msg.interactionId.length > 128) return;
    switch (msg.type) {
      case 'subscribe':
        hub.subscribe(msg.interactionId, subscriber, msg, config.agentAuthMode === 'webex' ? identity.orgUuid : undefined);
        break;
      case 'unsubscribe':
        hub.unsubscribe(msg.interactionId, subscriber);
        break;
      case 'summarize':
        hub.requestSummary(msg.interactionId);
        break;
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    clearInterval(heartbeat);
    hub.unsubscribeAll(subscriber);
  });
});

server.listen(config.port, () => {
  log({
    event: 'copilot_app_started',
    port: config.port,
    profiles: profiles.list().map((p) => p.id),
    agent_auth: config.agentAuthMode,
    insight_model: config.openai.insightModel,
  });
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    log({ event: 'copilot_app_stopping', signal });
    for (const ws of agentWss.clients) ws.close(1012, 'restarting');
    for (const ws of ingestWss.clients) ws.close(1012, 'restarting');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
