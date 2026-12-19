import { test } from 'node:test';
import assert from 'node:assert/strict';

// cloud.js is a browser script: give it a window object and load it.
globalThis.window = {};
await import('../cloud.js');
const { encodeWav, resample, SegmentRecorder } = window.CloudInterp;

const RATE = 48000;
const BLOCK = 2048; // same block size as the AudioWorklet

const noise = (n, amp) => Float32Array.from({ length: n }, () => (Math.random() * 2 - 1) * amp);
const tone = (n, amp) => Float32Array.from({ length: n }, (_, i) => Math.sin((2 * Math.PI * 220 * i) / RATE) * amp);

// Feeds `ms` of audio to the recorder, block by block, as the worklet would.
function feed(rec, ms, make) {
  const blocks = Math.round(ms / ((BLOCK / RATE) * 1000));
  for (let b = 0; b < blocks; b++) rec._block(make(BLOCK));
}

function recorderWithSegments() {
  const segments = [];
  const rec = new SegmentRecorder({ onSegment: (blob, info) => segments.push({ blob, info }) });
  rec.active = true;
  rec.ctx = { sampleRate: RATE };
  return { rec, segments };
}

test('encodeWav writes a 16 kHz, mono, 16-bit WAV header', async () => {
  const buf = Buffer.from(await encodeWav(new Float32Array(16000)).arrayBuffer());
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE');
  assert.equal(buf.readUInt16LE(22), 1, 'mono');
  assert.equal(buf.readUInt32LE(24), 16000, 'sample rate');
  assert.equal(buf.readUInt16LE(34), 16, 'bits per sample');
  assert.equal(buf.length, 44 + 16000 * 2);
});

test('resample converts 48 kHz to 16 kHz', () => {
  assert.equal(resample(new Float32Array(RATE), RATE).length, 16000);
});

test('one spoken sentence becomes one segment once the pause is long enough', () => {
  const { rec, segments } = recorderWithSegments();
  feed(rec, 600, (n) => noise(n, 0.004)); // calibration
  feed(rec, 300, (n) => noise(n, 0.004)); // quiet
  feed(rec, 1000, (n) => tone(n, 0.2));   // speech
  feed(rec, 1200, (n) => noise(n, 0.004)); // pause that closes the segment
  assert.equal(segments.length, 1);
  const { info } = segments[0];
  assert.ok(info.voicedMs >= 900 && info.voicedMs <= 1200, 'voiced ' + info.voicedMs);
  assert.ok(segments[0].blob.size > 16000 * 2 * 0.9, 'audio is present');
});

test('a short click is ignored', () => {
  const { rec, segments } = recorderWithSegments();
  feed(rec, 600, (n) => noise(n, 0.004));
  feed(rec, 100, (n) => tone(n, 0.2));
  feed(rec, 1200, (n) => noise(n, 0.004));
  assert.equal(segments.length, 0);
});

test('a paused recorder ignores speech until it is resumed', () => {
  const { rec, segments } = recorderWithSegments();
  feed(rec, 600, (n) => noise(n, 0.004));
  rec.pause();
  feed(rec, 1000, (n) => tone(n, 0.2));    // the page is playing its own translation
  feed(rec, 1200, (n) => noise(n, 0.004));
  assert.equal(segments.length, 0);
  rec.resume();
  feed(rec, 1000, (n) => tone(n, 0.2));
  feed(rec, 1200, (n) => noise(n, 0.004));
  assert.equal(segments.length, 1);
});
