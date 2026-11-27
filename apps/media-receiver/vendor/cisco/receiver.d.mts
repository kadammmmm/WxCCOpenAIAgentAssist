import type { ServerCredentials } from '@grpc/grpc-js';

export interface ForkTimestamp {
  seconds: string;
  nanos: number;
}

export interface ForkFrame {
  conversation_id: string;
  customer_org_id: string;
  additional_info: Record<string, string>;
  audio: {
    audio_data: Buffer;
    encoding: 'LINEAR16' | 'MULAW' | 'ALAW';
    sample_rate_hertz: 8000 | 16000;
    audio_timestamp: ForkTimestamp | null;
    role: 'CALLER' | 'AGENT';
    role_id: string;
  };
}

export interface StreamClosedInfo {
  streamId: string;
  conversationId: string | undefined;
  legs: Array<{ role: 'CALLER' | 'AGENT'; roleId: string }>;
}

export interface ReceiverOptions {
  address: string;
  credentials: ServerCredentials;
  verifyToken: (metadata: import('@grpc/grpc-js').Metadata) => Promise<Record<string, unknown>>;
  onAudio: (frame: ForkFrame, ctx: { signal: AbortSignal }) => void | Promise<void>;
  onStreamClosed?: (info: StreamClosedInfo) => void;
  log?: (event: Record<string, unknown>) => void;
  limits?: Partial<Record<string, number>>;
}

export const LIMITS: Readonly<Record<string, number>>;
export function startReceiver(
  options: ReceiverOptions,
): Promise<{ port: number; close: () => Promise<void> }>;
