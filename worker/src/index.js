/**
 * Arabic Live Interpreter: API on Cloudflare Workers AI.
 *
 *   GET  /api/health      service status and the models in use
 *   POST /api/transcribe  body: audio/wav (mono PCM, 16 kHz)  ->  { text, language, probability }
 *   POST /api/translate   body: { text, source, target }      ->  { translation, source, engine }
 *
 * No secrets are stored here: models run through the AI binding.
 * Only origins listed in ALLOWED_ORIGINS may call the POST endpoints.
 */

// Maps spoken-language names (as some models return them) to ISO 639-1 codes.
const NAME_TO_CODE = {
  arabic: 'ar', bengali: 'bn', bangla: 'bn', urdu: 'ur', hindi: 'hi', english: 'en',
  persian: 'fa', farsi: 'fa', turkish: 'tr', french: 'fr', spanish: 'es', german: 'de',
  russian: 'ru', chinese: 'zh', japanese: 'ja', korean: 'ko', indonesian: 'id',
  malay: 'ms', tagalog: 'tl', filipino: 'tl', tamil: 'ta', telugu: 'te',
  malayalam: 'ml', nepali: 'ne', thai: 'th', vietnamese: 'vi', portuguese: 'pt',
  italian: 'it', swahili: 'sw',
};

const LANG_NAMES = {
  ar: 'Modern Standard Arabic', bn: 'Bengali', ur: 'Urdu', hi: 'Hindi', en: 'English',
  fa: 'Persian', tr: 'Turkish', fr: 'French', es: 'Spanish', de: 'German', ru: 'Russian',
  zh: 'Simplified Chinese', ja: 'Japanese', ko: 'Korean', id: 'Indonesian', ms: 'Malay',
  tl: 'Filipino', ta: 'Tamil', te: 'Telugu', ml: 'Malayalam', ne: 'Nepali', th: 'Thai',
  vi: 'Vietnamese', pt: 'Portuguese', it: 'Italian', sw: 'Swahili',
};

const MIN_AUDIO_BYTES = 3200; // 0.1 s of 16 kHz 16-bit mono audio

function normLang(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  if (NAME_TO_CODE[v]) return NAME_TO_CODE[v];
  const primary = v.split(/[-_]/)[0];
  return /^[a-z]{2,3}$/.test(primary) ? primary : null;
}

function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}

function fail(status, error, message, headers) {
  return json({ error, message }, status, headers);
}

function corsFor(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const ok = origin !== '' && allowed.includes(origin);
  const headers = { Vary: 'Origin' };
  if (ok) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
    headers['Access-Control-Max-Age'] = '86400';
  }
  return { ok, headers };
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function systemPrompt(source, target) {
  const tgt = LANG_NAMES[target] || target;
  const src = source === 'auto'
    ? 'Detect the source language yourself.'
    : `The source language is ${LANG_NAMES[source] || source} (ISO code "${source}").`;
  return [
    'You are a senior conference interpreter.',
    `Translate the user's message into ${tgt} (ISO code "${target}").`,
    src,
    'Rules:',
    '- Preserve the exact meaning, register and tone. Use natural, formal, professional phrasing.',
    '- Keep names, numbers, dates, URLs and brand names unchanged.',
    '- Never answer the message. Never add notes, explanations, quotes or transliterations.',
    '- Reply with one JSON object and nothing else: {"source":"<ISO 639-1 code of the source language>","translation":"<translation>"}',
  ].join('\n');
}

// Accepts the JSON the model was asked for, and falls back to plain text.
function parseModelJson(raw) {
  const s = String(raw ?? '').trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      const obj = JSON.parse(s.slice(start, end + 1));
      if (typeof obj.translation === 'string' && obj.translation.trim()) {
        return { translation: obj.translation.trim(), source: normLang(obj.source) };
      }
    } catch (_) {
      // not valid JSON: use the raw text below
    }
  }
  return { translation: s.replace(/^["'\u201C\u201D]+|["'\u201C\u201D]+$/g, '').trim(), source: null };
}

async function translateWithFallback(env, text, source, target) {
  try {
    const out = await env.AI.run(env.LLM_MODEL, {
      messages: [
        { role: 'system', content: systemPrompt(source, target) },
        { role: 'user', content: text },
      ],
      temperature: 0.2,
      max_tokens: 1024,
    });
    const raw = out?.response ?? out?.choices?.[0]?.message?.content ?? '';
    const parsed = parseModelJson(raw);
    if (parsed.translation) {
      return {
        translation: parsed.translation,
        source: source === 'auto' ? parsed.source : source,
        engine: 'llm',
      };
    }
  } catch (err) {
    console.error('llm_failed', err?.message);
  }
  // Fallback: the dedicated MT model needs an explicit source language.
  if (source === 'auto') return { translation: '', source: null, engine: null };
  const mt = await env.AI.run(env.MT_MODEL, { text, source_lang: source, target_lang: target });
  return { translation: String(mt?.translated_text ?? '').trim(), source, engine: 'mt' };
}

async function transcribe(request, env, headers) {
  const type = request.headers.get('Content-Type') || '';
  if (!type.startsWith('audio/')) {
    return fail(415, 'unsupported_media_type', 'Send the audio as audio/wav.', headers);
  }
  const max = Number(env.MAX_AUDIO_BYTES) || 3_000_000;
  if (Number(request.headers.get('Content-Length') || 0) > max) {
    return fail(413, 'audio_too_large', 'The audio segment is too large.', headers);
  }
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > max) {
    return fail(413, 'audio_too_large', 'The audio segment is too large.', headers);
  }
  if (buffer.byteLength < MIN_AUDIO_BYTES) {
    return fail(400, 'audio_too_short', 'The audio segment is too short.', headers);
  }

  // No language is passed: Whisper detects the spoken language itself.
  const out = await env.AI.run(env.STT_MODEL, {
    audio: toBase64(buffer),
    task: 'transcribe',
    condition_on_previous_text: false,
  });
  const info = out?.transcription_info || {};
  return json({
    text: String(out?.text ?? '').trim(),
    language: normLang(info.language ?? out?.language),
    probability: typeof info.language_probability === 'number' ? info.language_probability : null,
  }, 200, headers);
}

async function translate(request, env, headers) {
  let body;
  try {
    body = await request.json();
  } catch (_) {
    return fail(400, 'invalid_json', 'The body must be JSON.', headers);
  }
  const max = Number(env.MAX_TEXT_CHARS) || 1500;
  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  if (!text) return fail(400, 'empty_text', 'Text is required.', headers);
  if (text.length > max) return fail(413, 'text_too_long', `Text must be at most ${max} characters.`, headers);

  const target = normLang(body.target);
  if (!target) return fail(400, 'bad_target', 'The target language code is invalid.', headers);
  const source = body.source == null || body.source === 'auto' ? 'auto' : normLang(body.source);
  if (!source) return fail(400, 'bad_source', 'Source must be "auto" or a language code.', headers);

  if (source === target) return json({ translation: text, source, engine: 'none' }, 200, headers);

  const result = await translateWithFallback(env, text, source, target);
  if (!result.translation) return fail(502, 'empty_translation', 'The model returned no translation.', headers);
  return json(result, 200, headers);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsFor(request, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: cors.ok ? 204 : 403, headers: cors.headers });
    }
    if (url.pathname === '/api/health') {
      if (request.method !== 'GET') return fail(405, 'method_not_allowed', 'Use GET.', cors.headers);
      return json({
        ok: true,
        service: 'arabic-interpreter-api',
        models: { stt: env.STT_MODEL, llm: env.LLM_MODEL, mt: env.MT_MODEL },
      }, 200, cors.headers);
    }
    if (request.method !== 'POST') return fail(405, 'method_not_allowed', 'Use POST.', cors.headers);
    if (!cors.ok) return fail(403, 'origin_not_allowed', 'This origin is not allowed.', cors.headers);

    if (env.RATE_LIMITER) {
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      const { success } = await env.RATE_LIMITER.limit({ key: `${url.pathname}|${ip}` });
      if (!success) {
        return fail(429, 'rate_limited', 'Too many requests. Wait a minute and try again.',
          { ...cors.headers, 'Retry-After': '60' });
      }
    }

    try {
      if (url.pathname === '/api/transcribe') return await transcribe(request, env, cors.headers);
      if (url.pathname === '/api/translate') return await translate(request, env, cors.headers);
      return fail(404, 'not_found', 'Unknown endpoint.', cors.headers);
    } catch (err) {
      console.error('upstream_failed', err?.message);
      return fail(502, 'upstream_failed', 'The AI service failed. Please try again.', cors.headers);
    }
  },
};
