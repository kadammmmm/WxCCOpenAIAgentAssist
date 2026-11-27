// Simulates Webex Contact Center Media Forking: opens caller and agent gRPC streams and
// sends 20 ms G.711 mu-law frames, the same shape Webex sends.
//
//   node test/simulate-webex.mjs --target localhost:8080 [--tls] [--token <jws>] [--seconds 6]
//   [--conversation <id>]
//
// Against a real deployment, Webex-signed JWS tokens are required, so this is mainly for
// local runs with DEV_INSECURE_AUTH=true.

import grpc from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    target: { type: 'string', default: 'localhost:8080' },
    tls: { type: 'boolean', default: false },
    token: { type: 'string', default: 'dev-token' },
    seconds: { type: 'string', default: '6' },
    conversation: { type: 'string', default: `sim-${Date.now()}` },
    org: { type: 'string', default: 'dev-org' },
  },
});

const root = fileURLToPath(new URL('../apps/media-receiver/proto/', import.meta.url));
const def = loadSync([root + 'com/cisco/wcc/ccai/media/v1/conversationaudioforking.proto', root + 'com/cisco/wcc/ccai/v1/health.proto'], {
  includeDirs: [root], keepCase: true, longs: String, enums: String, defaults: true,
});
const ccai = grpc.loadPackageDefinition(def).com.cisco.wcc.ccai;
const creds = args.tls ? grpc.credentials.createSsl() : grpc.credentials.createInsecure();

const health = new ccai.v1.Health(args.target, creds);
await new Promise((resolve) => health.Check({ service: '' }, (err, res) => {
  console.log(JSON.stringify({ event: 'health', status: err ? `error: ${err.details}` : res.status }));
  resolve();
}));

const client = new ccai.media.v1.ConversationAudio(args.target, creds);

// mu-law encode a sine tone so the audio is real-looking (not silence).
function muLaw(sample) {
  const BIAS = 0x84, CLIP = 32635;
  let sign = (sample >> 8) & 0x80;
  if (sign) sample = -sample;
  if (sample > CLIP) sample = CLIP;
  sample += BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (sample & mask) === 0 && exponent > 0; exponent--, mask >>= 1);
  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}
function frame(freq, offset) {
  const buf = Buffer.alloc(160); // 20 ms at 8 kHz
  for (let i = 0; i < 160; i++) buf[i] = muLaw(Math.round(8000 * Math.sin((2 * Math.PI * freq * (offset + i)) / 8000)));
  return buf;
}

function streamLeg(role, roleId, freq) {
  return new Promise((resolve) => {
    const md = new grpc.Metadata();
    md.set('authorization', `Bearer ${args.token}`);
    const call = client.StreamConversationAudio(md);
    let responses = 0;
    call.on('data', (r) => { responses++; console.log(JSON.stringify({ event: 'response', role, ...r })); });
    call.on('error', (e) => { console.log(JSON.stringify({ event: 'stream_error', role, code: e.code, details: e.details })); resolve(); });
    call.on('end', () => { console.log(JSON.stringify({ event: 'stream_end', role, responses })); resolve(); });

    // Opening metadata-only message, as Webex sends.
    call.write({
      conversation_id: args.conversation, customer_org_id: args.org,
      audio: { audio_data: Buffer.alloc(0), encoding: 'MULAW', sample_rate_hertz: 8000, role, role_id: roleId },
    });
    const total = Number(args.seconds) * 50;
    let n = 0;
    const timer = setInterval(() => {
      if (n >= total) { clearInterval(timer); call.end(); return; }
      const now = Date.now();
      call.write({
        conversation_id: args.conversation,
        audio: {
          audio_data: frame(freq, n * 160),
          audio_timestamp: { seconds: String(Math.floor(now / 1000)), nanos: (now % 1000) * 1e6 },
          role, role_id: roleId,
        },
      });
      n++;
    }, 20);
  });
}

console.log(JSON.stringify({ event: 'simulating', conversation: args.conversation, target: args.target }));
await Promise.all([streamLeg('CALLER', 'caller-leg-1', 440), streamLeg('AGENT', 'agent-leg-1', 660)]);
process.exit(0);
