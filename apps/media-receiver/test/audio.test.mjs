import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAudioPipeline, decodeToPcm16, Resampler } from '../dist/audio.js';

test('G.711 mu-law decodes to the reference values', () => {
  const pcm = decodeToPcm16(Buffer.from([0xff, 0x7f, 0x00, 0x80]), 'MULAW');
  assert.deepEqual([...pcm], [0, 0, -32124, 32124]);
});

test('G.711 A-law decodes to the reference values', () => {
  const pcm = decodeToPcm16(Buffer.from([0xd5, 0x55, 0xaa, 0x2a]), 'ALAW');
  assert.deepEqual([...pcm], [8, -8, 32256, -32256]);
});

test('8 kHz G.711 passes through untouched', () => {
  const p = createAudioPipeline('MULAW', 8000);
  const input = Buffer.from([1, 2, 3]);
  assert.equal(p.format.type, 'audio/pcmu');
  assert.equal(p.convert(input), input);
  assert.equal(createAudioPipeline('ALAW', 8000).format.type, 'audio/pcma');
});

test('passthrough can be disabled, producing 24 kHz PCM', () => {
  const p = createAudioPipeline('MULAW', 8000, { allowG711Passthrough: false });
  assert.deepEqual(p.format, { type: 'audio/pcm', rate: 24000 });
  assert.equal(p.convert(Buffer.alloc(160, 0xff)).length, 480 * 2); // 20 ms at 24 kHz
});

test('16 kHz LINEAR16 resamples to 24 kHz with no drift across chunks', () => {
  const p = createAudioPipeline('LINEAR16', 16000);
  let samples = 0;
  for (let i = 0; i < 100; i++) samples += p.convert(Buffer.alloc(640)).length / 2; // 100 x 20 ms
  assert.ok(Math.abs(samples - 48000) <= 2, `expected ~48000 samples, got ${samples}`);
});

test('resampler interpolates smoothly across chunk boundaries', () => {
  const r = new Resampler(8000, 24000);
  const a = r.process(Int16Array.from([0, 300]));
  const b = r.process(Int16Array.from([600, 900]));
  const all = [...a, ...b];
  for (let i = 1; i < all.length; i++) assert.ok(Math.abs(all[i] - all[i - 1]) <= 101, `jump at ${i}: ${all}`);
});
