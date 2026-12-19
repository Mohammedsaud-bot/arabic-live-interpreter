import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';

const ORIGIN = 'https://mohammedsaud-bot.github.io';
const BASE = 'https://api.example.test';

// Fake Workers AI binding: records every call and returns canned answers.
function makeEnv(opts = {}) {
  const calls = [];
  const env = {
    ALLOWED_ORIGINS: `${ORIGIN},http://localhost:8080`,
    STT_MODEL: '@cf/openai/whisper-large-v3-turbo',
    LLM_MODEL: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    MT_MODEL: '@cf/meta/m2m100-1.2b',
    MAX_AUDIO_BYTES: '3000000',
    MAX_TEXT_CHARS: '1500',
    ...(opts.vars || {}),
    AI: {
      async run(model, input) {
        calls.push({ model, input });
        if (opts.ai) return opts.ai(model, input);
        if (model === env.STT_MODEL) {
          return { text: ' مرحبا ', transcription_info: { language: 'bn', language_probability: 0.93 } };
        }
        if (model === env.MT_MODEL) return { translated_text: 'Hello (MT)' };
        return { response: '{"source":"bn","translation":"مرحباً بكم"}' };
      },
    },
    RATE_LIMITER: { async limit() { return { success: opts.allow ?? true }; } },
  };
  return { env, calls };
}

const req = (path, { method = 'POST', body, headers = {} } = {}) =>
  new Request(BASE + path, { method, body, headers: { Origin: ORIGIN, ...headers } });

const json = (obj) => ({ body: JSON.stringify(obj), headers: { 'Content-Type': 'application/json' } });

test('preflight from an allowed origin gets CORS headers', async () => {
  const { env } = makeEnv();
  const res = await worker.fetch(req('/api/transcribe', { method: 'OPTIONS' }), env);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
});

test('POST from an unknown origin is refused', async () => {
  const { env, calls } = makeEnv();
  const res = await worker.fetch(
    new Request(BASE + '/api/translate', { method: 'POST', body: '{}', headers: { Origin: 'https://evil.example' } }),
    env,
  );
  assert.equal(res.status, 403);
  assert.equal(calls.length, 0);
});

test('health reports the service and its models', async () => {
  const { env } = makeEnv();
  const res = await worker.fetch(req('/api/health', { method: 'GET' }), env);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.models.stt, env.STT_MODEL);
});

test('transcribe returns the text and the detected language', async () => {
  const { env, calls } = makeEnv();
  const bytes = new Uint8Array(32000).fill(7);
  const res = await worker.fetch(req('/api/transcribe', { body: bytes, headers: { 'Content-Type': 'audio/wav' } }), env);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.text, 'مرحبا');
  assert.equal(body.language, 'bn');
  assert.equal(body.probability, 0.93);
  assert.equal(calls[0].model, env.STT_MODEL);
  assert.equal(Buffer.from(calls[0].input.audio, 'base64').length, bytes.length);
  assert.equal(calls[0].input.language, undefined, 'language must be auto-detected, not passed');
});

test('transcribe rejects non-audio, short and oversized uploads', async () => {
  const { env } = makeEnv({ vars: { MAX_AUDIO_BYTES: '20000' } });
  const text = await worker.fetch(req('/api/transcribe', { body: 'abc', headers: { 'Content-Type': 'text/plain' } }), env);
  assert.equal(text.status, 415);
  const short = await worker.fetch(req('/api/transcribe', { body: new Uint8Array(100), headers: { 'Content-Type': 'audio/wav' } }), env);
  assert.equal(short.status, 400);
  const big = await worker.fetch(req('/api/transcribe', { body: new Uint8Array(30000), headers: { 'Content-Type': 'audio/wav' } }), env);
  assert.equal(big.status, 413);
});

test('translate detects the source language and returns the translation', async () => {
  const { env, calls } = makeEnv();
  const res = await worker.fetch(req('/api/translate', json({ text: 'আপনি কেমন আছেন?', source: 'auto', target: 'ar' })), env);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.translation, 'مرحباً بكم');
  assert.equal(body.source, 'bn');
  assert.equal(body.engine, 'llm');
  assert.equal(calls[0].model, env.LLM_MODEL);
  assert.equal(calls[0].input.messages[0].role, 'system');
  assert.equal(calls[0].input.messages[1].content, 'আপনি কেমন আছেন?');
});

test('plain-text model output is accepted as the translation', async () => {
  const { env } = makeEnv({ ai: async () => ({ response: 'Hello there' }) });
  const res = await worker.fetch(req('/api/translate', json({ text: 'مرحبا', source: 'ar', target: 'en' })), env);
  const body = await res.json();
  assert.equal(body.translation, 'Hello there');
  assert.equal(body.source, 'ar');
});

test('falls back to the MT model when the LLM fails', async () => {
  const { env } = makeEnv({
    ai: async (model) => {
      if (model.includes('llama')) throw new Error('busy');
      return { translated_text: 'Hello' };
    },
  });
  const res = await worker.fetch(req('/api/translate', json({ text: 'مرحبا', source: 'ar', target: 'en' })), env);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.translation, 'Hello');
  assert.equal(body.engine, 'mt');
});

test('same source and target returns the text without calling a model', async () => {
  const { env, calls } = makeEnv();
  const res = await worker.fetch(req('/api/translate', json({ text: 'مرحبا', source: 'ar', target: 'ar' })), env);
  const body = await res.json();
  assert.equal(body.translation, 'مرحبا');
  assert.equal(calls.length, 0);
});

test('translate validates its input', async () => {
  const { env } = makeEnv({ vars: { MAX_TEXT_CHARS: '5' } });
  const bad = { body: '{not json', headers: { 'Content-Type': 'application/json' } };
  assert.equal((await worker.fetch(req('/api/translate', bad), env)).status, 400);
  assert.equal((await worker.fetch(req('/api/translate', json({ text: 'hi', target: 'x1!' })), env)).status, 400);
  assert.equal((await worker.fetch(req('/api/translate', json({ text: '', target: 'en' })), env)).status, 400);
  assert.equal((await worker.fetch(req('/api/translate', json({ text: 'abcdefgh', target: 'en' })), env)).status, 413);
});

test('a refused rate limit returns 429 with Retry-After', async () => {
  const { env } = makeEnv({ allow: false });
  const res = await worker.fetch(req('/api/translate', json({ text: 'a', target: 'en' })), env);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('Retry-After'), '60');
});
