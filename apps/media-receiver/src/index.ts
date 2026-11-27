// Entry point: Webex Media Forking (gRPC) in, OpenAI Realtime transcription (WebSocket) out,
// transcript text forwarded to the copilot app (WebSocket).

import { readFileSync } from 'node:fs';
import { grpc } from '../vendor/cisco/protocol.mjs';
import { createVerifier } from '../vendor/cisco/auth.mjs';
import { startReceiver, type ForkFrame, type StreamClosedInfo } from '../vendor/cisco/receiver.mjs';
import { loadConfig } from './config.js';
import { createAudioPipeline, type AudioPipeline } from './audio.js';
import { TranscriptionSession } from './transcription.js';
import { CopilotLink } from './copilot-link.js';

const log = (event: Record<string, unknown>) => console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));

const config = loadConfig();
const copilot = new CopilotLink(config.copilot.ingestUrl, config.copilot.sharedSecret, log);
copilot.start();

if (!config.openai.apiKey) {
  log({ event: 'openai_not_configured', effect: 'audio is received but not transcribed' });
}
const allowG711Passthrough = process.env.AUDIO_G711_PASSTHROUGH !== 'false';

interface Leg {
  conversationId: string;
  orgId: string;
  role: 'CALLER' | 'AGENT';
  roleId: string;
  pipeline: AudioPipeline;
  session: TranscriptionSession | undefined;
  lastAudioTimestamp?: number;
}

const legs = new Map<string, Leg>();
const legKey = (conversationId: string, role: string, roleId: string) => `${conversationId}|${role}|${roleId}`;

function toMillis(ts: ForkFrame['audio']['audio_timestamp']): number | undefined {
  if (!ts) return undefined;
  return Number(ts.seconds) * 1000 + Math.floor(ts.nanos / 1e6);
}

function openLeg(frame: ForkFrame): Leg {
  const { conversation_id: conversationId, customer_org_id: orgId } = frame;
  const { role, role_id: roleId, encoding, sample_rate_hertz: rate } = frame.audio;
  const pipeline = createAudioPipeline(encoding, rate, { allowG711Passthrough });
  const leg: Leg = { conversationId, orgId, role, roleId, pipeline, session: undefined };

  if (config.openai.apiKey) {
    leg.session = new TranscriptionSession({
      apiKey: config.openai.apiKey,
      url: config.openai.realtimeUrl,
      model: config.openai.transcribeModel,
      language: config.openai.language,
      prompt: config.openai.prompt,
      format: pipeline.format,
      bytesPerSecond: pipeline.bytesPerSecond,
      log,
      label: { conversation_id: conversationId, role },
      onTranscript: ({ itemId, text, final }) =>
        copilot.send({
          type: 'transcript',
          conversationId,
          orgId,
          role,
          roleId,
          itemId,
          text,
          final,
          receivedAt: Date.now(),
          audioTimestamp: leg.lastAudioTimestamp,
        }),
    });
    leg.session.start();
  }
  copilot.send({ type: 'leg_started', conversationId, orgId, role, roleId, at: Date.now() });
  log({ event: 'leg_started', conversation_id: conversationId, role, encoding, sample_rate_hertz: rate, openai_format: pipeline.format.type });
  return leg;
}

/** Hot path: called for every validated audio frame. Synchronous and non-blocking. */
function onAudio(frame: ForkFrame): void {
  const key = legKey(frame.conversation_id, frame.audio.role, frame.audio.role_id);
  let leg = legs.get(key);
  if (!leg) {
    leg = openLeg(frame);
    legs.set(key, leg);
  }
  leg.lastAudioTimestamp = toMillis(frame.audio.audio_timestamp) ?? leg.lastAudioTimestamp;
  leg.session?.append(leg.pipeline.convert(frame.audio.audio_data));
}

function onStreamClosed(info: StreamClosedInfo): void {
  if (!info.conversationId) return;
  for (const { role, roleId } of info.legs) {
    const key = legKey(info.conversationId, role, roleId);
    const leg = legs.get(key);
    if (!leg) continue;
    leg.session?.close();
    legs.delete(key);
    copilot.send({ type: 'leg_closed', conversationId: leg.conversationId, orgId: leg.orgId, role, roleId, at: Date.now() });
    log({ event: 'leg_closed', conversation_id: leg.conversationId, role });
  }
}

let verifyToken: (metadata: grpc.Metadata) => Promise<Record<string, unknown>>;
if (config.auth) {
  verifyToken = createVerifier(config.auth);
} else if (config.devInsecureAuth) {
  log({ event: 'WARNING_dev_insecure_auth', detail: 'JWS validation is disabled. Never use this outside local tests.' });
  verifyToken = async () => ({ 'com.cisco.org.uuid': process.env.CUSTOMER_ORG_ID ?? 'dev-org' });
} else {
  verifyToken = async () => {
    throw new Error('Receiver auth is not configured');
  };
}

const credentials = config.tls
  ? grpc.ServerCredentials.createSsl(
      null,
      [{ cert_chain: readFileSync(config.tls.certFile), private_key: readFileSync(config.tls.keyFile) }],
      false,
    )
  : // Plaintext HTTP/2 (h2c) behind a TLS-terminating edge such as Fly.io's TLS handler.
    grpc.ServerCredentials.createInsecure();

const receiver = await startReceiver({
  address: `0.0.0.0:${config.port}`,
  credentials,
  verifyToken,
  onAudio,
  onStreamClosed,
  log,
});
log({
  event: 'receiver_started',
  port: receiver.port,
  tls: config.tls ? 'in-process' : 'terminated-upstream',
  auth: config.auth ? 'jws' : config.devInsecureAuth ? 'DEV-INSECURE' : 'not-configured',
});

let shuttingDown = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    log({ event: 'receiver_draining', signal });
    await receiver.close();
    copilot.stop();
    process.exit(0);
  });
}
