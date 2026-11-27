// One OpenAI Realtime transcription WebSocket per call leg (caller or agent).
//
// Audio is batched to ~100 ms before sending, buffered while the socket connects or
// reconnects (bounded), and never blocks the gRPC receive path.

import WebSocket from 'ws';
import type { OpenAIAudioFormat } from './audio.js';

export interface TranscriptEvent {
  itemId: string;
  text: string;
  final: boolean;
}

export interface TranscriptionOptions {
  apiKey: string;
  url: string;
  model: string;
  language?: string;
  prompt?: string;
  format: OpenAIAudioFormat;
  bytesPerSecond: number;
  onTranscript: (event: TranscriptEvent) => void;
  log: (event: Record<string, unknown>) => void;
  label: Record<string, unknown>;
}

const BATCH_MS = 100;
const MAX_BUFFER_SECONDS = 10;
const MAX_RECONNECTS = 5;

export class TranscriptionSession {
  private ws: WebSocket | undefined;
  private ready = false;
  private closed = false;
  private reconnects = 0;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private batch: Buffer[] = [];
  private batchBytes = 0;
  private batchTimer: NodeJS.Timeout | undefined;
  private droppedBytes = 0;

  constructor(private readonly opts: TranscriptionOptions) {}

  start(): void {
    this.connect();
  }

  /** Called from the gRPC data path: must stay synchronous and cheap. */
  append(audio: Buffer): void {
    if (this.closed || audio.length === 0) return;
    this.batch.push(audio);
    this.batchBytes += audio.length;
    if (this.batchBytes >= (this.opts.bytesPerSecond * BATCH_MS) / 1000) {
      this.flushBatch();
    } else if (!this.batchTimer) {
      this.batchTimer = setTimeout(() => this.flushBatch(), BATCH_MS);
      this.batchTimer.unref();
    }
  }

  close(): void {
    if (this.closed) return;
    this.flushBatch();
    this.closed = true;
    clearTimeout(this.batchTimer);
    // Give the server a moment to emit the final transcript for the last utterance.
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
      } catch {
        /* ignore */
      }
      setTimeout(() => ws.close(1000, 'call leg ended'), 3000).unref();
    } else {
      ws?.terminate();
    }
    if (this.droppedBytes) {
      this.opts.log({ event: 'transcription_audio_dropped', ...this.opts.label, bytes: this.droppedBytes });
    }
  }

  private flushBatch(): void {
    clearTimeout(this.batchTimer);
    this.batchTimer = undefined;
    if (!this.batchBytes) return;
    const chunk = Buffer.concat(this.batch, this.batchBytes);
    this.batch = [];
    this.batchBytes = 0;
    if (this.ready && this.ws?.readyState === WebSocket.OPEN) {
      this.sendAudio(chunk);
      return;
    }
    // Not connected yet: keep the most recent audio, drop the oldest beyond the cap.
    this.pending.push(chunk);
    this.pendingBytes += chunk.length;
    const cap = this.opts.bytesPerSecond * MAX_BUFFER_SECONDS;
    while (this.pendingBytes > cap && this.pending.length) {
      const dropped = this.pending.shift()!;
      this.pendingBytes -= dropped.length;
      this.droppedBytes += dropped.length;
    }
  }

  private sendAudio(chunk: Buffer): void {
    this.ws!.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: chunk.toString('base64') }));
  }

  private connect(): void {
    const { apiKey, url, model, language, prompt, format, log, label } = this.opts;
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${apiKey}` } });
    this.ws = ws;
    this.ready = false;

    ws.on('open', () => {
      ws.send(
        JSON.stringify({
          type: 'session.update',
          session: {
            type: 'transcription',
            audio: {
              input: {
                format,
                transcription: { model, ...(language ? { language } : {}), ...(prompt ? { prompt } : {}) },
                turn_detection: {
                  type: 'server_vad',
                  threshold: 0.5,
                  prefix_padding_ms: 300,
                  silence_duration_ms: 500,
                },
                noise_reduction: { type: 'near_field' },
              },
            },
          },
        }),
      );
      this.ready = true;
      this.reconnects = 0;
      for (const chunk of this.pending) this.sendAudio(chunk);
      this.pending = [];
      this.pendingBytes = 0;
      log({ event: 'transcription_connected', ...label, format: format.type });
    });

    ws.on('message', (raw) => {
      let msg: { type?: string; item_id?: string; delta?: string; transcript?: string; error?: unknown };
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      switch (msg.type) {
        case 'conversation.item.input_audio_transcription.delta':
          if (msg.item_id && msg.delta) this.opts.onTranscript({ itemId: msg.item_id, text: msg.delta, final: false });
          break;
        case 'conversation.item.input_audio_transcription.completed':
          if (msg.item_id && msg.transcript?.trim()) {
            this.opts.onTranscript({ itemId: msg.item_id, text: msg.transcript.trim(), final: true });
          }
          break;
        case 'error':
          log({ event: 'transcription_error', ...label, error: msg.error });
          break;
      }
    });

    ws.on('error', (error) => {
      log({ event: 'transcription_socket_error', ...label, message: error.message });
    });

    ws.on('close', (code) => {
      this.ready = false;
      if (this.closed) return;
      if (this.reconnects >= MAX_RECONNECTS) {
        log({ event: 'transcription_gave_up', ...label, code });
        this.closed = true;
        return;
      }
      const delay = Math.min(250 * 2 ** this.reconnects++, 4000);
      log({ event: 'transcription_reconnecting', ...label, code, delay_ms: delay });
      setTimeout(() => !this.closed && this.connect(), delay).unref();
    });
  }
}
