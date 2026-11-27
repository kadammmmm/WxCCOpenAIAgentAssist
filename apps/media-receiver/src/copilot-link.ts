// Outbound WebSocket from the receiver to the copilot app. Carries text events only;
// audio never leaves the receiver except to OpenAI.

import WebSocket from 'ws';

/** Events sent to the copilot app. Keep in sync with apps/copilot-app/src/types.ts. */
export type IngestEvent =
  | {
      type: 'transcript';
      conversationId: string;
      orgId: string;
      role: 'CALLER' | 'AGENT';
      roleId: string;
      itemId: string;
      text: string;
      final: boolean;
      receivedAt: number;
      audioTimestamp?: number;
    }
  | { type: 'leg_started'; conversationId: string; orgId: string; role: 'CALLER' | 'AGENT'; roleId: string; at: number }
  | { type: 'leg_closed'; conversationId: string; orgId: string; role: 'CALLER' | 'AGENT'; roleId: string; at: number };

const MAX_QUEUE = 2000;

export class CopilotLink {
  private ws: WebSocket | undefined;
  private queue: string[] = [];
  private attempt = 0;
  private stopped = false;
  private heartbeat: NodeJS.Timeout | undefined;

  constructor(
    private readonly url: string | undefined,
    private readonly secret: string | undefined,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  start(): void {
    if (!this.url) {
      this.log({ event: 'copilot_link_disabled', reason: 'COPILOT_INGEST_URL not set; transcripts are logged only' });
      return;
    }
    if (!this.secret) throw new Error('INGEST_SHARED_SECRET is required when COPILOT_INGEST_URL is set.');
    this.connect();
  }

  send(event: IngestEvent): void {
    if (!this.url) {
      if (event.type !== 'transcript' || event.final) this.log({ event: 'ingest_event', ...event });
      return;
    }
    const data = JSON.stringify(event);
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(data);
      return;
    }
    // Deltas are disposable; finals and lifecycle events are worth buffering.
    if (event.type === 'transcript' && !event.final) return;
    this.queue.push(data);
    if (this.queue.length > MAX_QUEUE) this.queue.shift();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.heartbeat);
    this.ws?.close(1001, 'receiver shutting down');
  }

  private connect(): void {
    const ws = new WebSocket(this.url!, { headers: { Authorization: `Bearer ${this.secret}` } });
    this.ws = ws;
    let alive = true;

    ws.on('open', () => {
      this.attempt = 0;
      this.log({ event: 'copilot_link_connected' });
      for (const data of this.queue) ws.send(data);
      this.queue = [];
      clearInterval(this.heartbeat);
      this.heartbeat = setInterval(() => {
        if (!alive) return ws.terminate();
        alive = false;
        ws.ping();
      }, 20_000);
      this.heartbeat.unref();
    });
    ws.on('pong', () => (alive = true));
    ws.on('error', (error) => this.log({ event: 'copilot_link_error', message: error.message }));
    ws.on('close', (code) => {
      clearInterval(this.heartbeat);
      if (this.stopped) return;
      const delay = Math.min(500 * 2 ** this.attempt++, 15_000);
      this.log({ event: 'copilot_link_reconnecting', code, delay_ms: delay });
      setTimeout(() => this.connect(), delay).unref();
    });
  }
}
