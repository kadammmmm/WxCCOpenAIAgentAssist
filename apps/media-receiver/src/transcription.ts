// One OpenAI Realtime transcription WebSocket per call leg (caller or agent).
//
// Audio is batched to ~100 ms before sending, buffered while the socket connects or
// reconnects (bounded), and never blocks the gRPC receive path.
//
// Utterance segmentation:
//   server: OpenAI server VAD ends each turn and sends a "completed" event (gpt-4o-transcribe).
//   client: streaming models such as gpt-live-transcribe reject turn detection and send one
//           continuous stream of deltas, so utterances are cut here on punctuation plus a pause.

import type { Agent } from 'node:http';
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
  /** Optional HTTP(S) agent, for example to reach OpenAI through an outbound proxy. */
  agent?: Agent;
  /** Defaults to "client" for streaming models (name contains "live"), otherwise "server". */
  segmentation?: 'server' | 'client';
}

/** Pause after sentence-ending punctuation before an utterance is considered complete. */
const SENTENCE_PAUSE_MS = 350;
/** Pause after any other word before an utterance is considered complete. */
const WORD_PAUSE_MS = 1200;
/** Long turns are split at the next sentence end, so analysis is not held until the caller stops. */
const LONG_SEGMENT_CHARS = 200;

export function defaultSegmentation(model: string): 'server' | 'client' {
  return /live/i.test(model) ? 'client' : 'server';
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
  private readonly segmentation: 'server' | 'client';
  private segment: { id: string; text: string } | undefined;
  private segmentCount = 0;
  private segmentTimer: NodeJS.Timeout | undefined;
  private uncommittedBytes = 0;

  constructor(private readonly opts: TranscriptionOptions) {
    this.segmentation = opts.segmentation ?? defaultSegmentation(opts.model);
  }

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
      // With server VAD, commit any speech still in the buffer (OpenAI needs at least 100 ms).
      if (this.segmentation === 'server' && this.uncommittedBytes >= this.opts.bytesPerSecond / 10) {
        try {
          ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
        } catch {
          /* ignore */
        }
      }
      // Streaming models trail the audio by about a second; let the last words arrive.
      setTimeout(() => {
        this.flushSegment();
        ws.close(1000, 'call leg ended');
      }, 3000).unref();
    } else {
      this.flushSegment();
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

  private onStreamingDelta(itemId: string, delta: string): void {
    if (!this.segment) {
      // Leading whitespace from the model is noise at the start of an utterance.
      delta = delta.trimStart();
      if (!delta) return;
      this.segment = { id: `${itemId}-${++this.segmentCount}`, text: '' };
    }
    this.segment.text += delta;
    this.opts.onTranscript({ itemId: this.segment.id, text: delta, final: false });
    clearTimeout(this.segmentTimer);
    const endsSentence = /[.?!]["')\]]*\s*$/.test(this.segment.text);
    if (endsSentence && this.segment.text.length >= LONG_SEGMENT_CHARS) {
      this.flushSegment();
      return;
    }
    this.segmentTimer = setTimeout(() => this.flushSegment(), endsSentence ? SENTENCE_PAUSE_MS : WORD_PAUSE_MS);
    this.segmentTimer.unref();
  }

  private flushSegment(): void {
    clearTimeout(this.segmentTimer);
    const segment = this.segment;
    this.segment = undefined;
    const text = segment?.text.trim();
    if (segment && text) this.opts.onTranscript({ itemId: segment.id, text, final: true });
  }

  private sendAudio(chunk: Buffer): void {
    this.uncommittedBytes += chunk.length;
    this.ws!.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: chunk.toString('base64') }));
  }

  private connect(): void {
    const { apiKey, url, model, language, prompt, format, log, label } = this.opts;
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${apiKey}` }, agent: this.opts.agent });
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
                ...(this.segmentation === 'server'
                  ? {
                      turn_detection: {
                        type: 'server_vad',
                        threshold: 0.5,
                        prefix_padding_ms: 300,
                        silence_duration_ms: 500,
                      },
                      noise_reduction: { type: 'near_field' },
                    }
                  : {}),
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
          if (!msg.item_id || !msg.delta) break;
          if (this.segmentation === 'client') this.onStreamingDelta(msg.item_id, msg.delta);
          else this.opts.onTranscript({ itemId: msg.item_id, text: msg.delta, final: false });
          break;
        case 'conversation.item.input_audio_transcription.completed':
          if (this.segmentation === 'client') {
            this.flushSegment();
            break;
          }
          if (msg.item_id && msg.transcript?.trim()) {
            this.opts.onTranscript({ itemId: msg.item_id, text: msg.transcript.trim(), final: true });
          }
          break;
        case 'input_audio_buffer.committed':
        case 'input_audio_buffer.cleared':
          this.uncommittedBytes = 0;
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
