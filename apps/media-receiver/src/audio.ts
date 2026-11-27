// Audio conversion between Webex Media Forking frames and OpenAI Realtime input formats.
//
// Webex sends raw mono LINEAR16, MULAW or ALAW at 8 or 16 kHz with no header.
// OpenAI Realtime accepts G.711 (audio/pcmu, audio/pcma) at 8 kHz, or 16-bit PCM at 24 kHz.
// G.711 at 8 kHz passes straight through; everything else is decoded and resampled to 24 kHz.

export type WebexEncoding = 'LINEAR16' | 'MULAW' | 'ALAW';

export type OpenAIAudioFormat =
  | { type: 'audio/pcmu' }
  | { type: 'audio/pcma' }
  | { type: 'audio/pcm'; rate: 24000 };

export interface AudioPipeline {
  format: OpenAIAudioFormat;
  /** Bytes of converted audio per second, used for batching. */
  bytesPerSecond: number;
  convert(input: Buffer): Buffer;
}

const MULAW_TABLE = new Int16Array(256);
const ALAW_TABLE = new Int16Array(256);
for (let i = 0; i < 256; i++) {
  // ITU-T G.711 mu-law decode.
  const u = ~i & 0xff;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  let sample = (((mantissa << 3) + 0x84) << exponent) - 0x84;
  MULAW_TABLE[i] = u & 0x80 ? -sample : sample;

  // ITU-T G.711 A-law decode.
  const a = i ^ 0x55;
  let t = (a & 0x0f) << 4;
  const segment = (a & 0x70) >> 4;
  if (segment === 0) t += 8;
  else if (segment === 1) t += 0x108;
  else t = (t + 0x108) << (segment - 1);
  ALAW_TABLE[i] = a & 0x80 ? t : -t;
}

export function decodeToPcm16(input: Buffer, encoding: WebexEncoding): Int16Array {
  if (encoding === 'LINEAR16') {
    // Little-endian 16-bit samples. Copy so alignment never matters.
    const out = new Int16Array(Math.floor(input.length / 2));
    for (let i = 0; i < out.length; i++) out[i] = input.readInt16LE(i * 2);
    return out;
  }
  const table = encoding === 'MULAW' ? MULAW_TABLE : ALAW_TABLE;
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) out[i] = table[input[i]!]!;
  return out;
}

/** Stateful linear-interpolation resampler, so chunk boundaries do not click. */
export class Resampler {
  private prev = 0;
  private pos = 0;
  private readonly step: number;

  constructor(inRate: number, outRate: number) {
    this.step = inRate / outRate;
  }

  process(input: Int16Array): Int16Array {
    if (input.length === 0) return new Int16Array(0);
    const srcLength = input.length + 1;
    const at = (i: number) => (i === 0 ? this.prev : input[i - 1]!);
    const out = new Int16Array(Math.ceil((srcLength - 1 - this.pos) / this.step) + 1);
    let n = 0;
    let p = this.pos;
    while (p < srcLength - 1) {
      const i = Math.floor(p);
      const f = p - i;
      out[n++] = Math.round(at(i) * (1 - f) + at(i + 1) * f);
      p += this.step;
    }
    this.pos = p - (srcLength - 1);
    this.prev = input[input.length - 1]!;
    return out.subarray(0, n);
  }
}

function pcm16ToBuffer(samples: Int16Array): Buffer {
  const out = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) out.writeInt16LE(samples[i]!, i * 2);
  return out;
}

export function createAudioPipeline(
  encoding: WebexEncoding,
  sampleRate: number,
  options: { allowG711Passthrough?: boolean } = {},
): AudioPipeline {
  const passthrough = options.allowG711Passthrough ?? true;
  if (passthrough && sampleRate === 8000 && encoding === 'MULAW') {
    return { format: { type: 'audio/pcmu' }, bytesPerSecond: 8000, convert: (b) => b };
  }
  if (passthrough && sampleRate === 8000 && encoding === 'ALAW') {
    return { format: { type: 'audio/pcma' }, bytesPerSecond: 8000, convert: (b) => b };
  }
  const resampler = new Resampler(sampleRate, 24000);
  return {
    format: { type: 'audio/pcm', rate: 24000 },
    bytesPerSecond: 48000,
    convert: (b) => pcm16ToBuffer(resampler.process(decodeToPcm16(b, encoding))),
  };
}
