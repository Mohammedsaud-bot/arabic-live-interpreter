/*
 * Arabic Live Interpreter: browser side of the Cloudflare backend.
 *
 * - SegmentRecorder: listens to the microphone, detects speech with an adaptive
 *   noise floor, and emits one complete utterance at a time as 16 kHz mono WAV.
 * - transcribe() / translate(): calls to the Worker (automatic language detection).
 *
 * Exposed as window.CloudInterp. No keys are stored in the page.
 */
(function () {
  'use strict';

  const TARGET_RATE = 16000;
  const PRE_ROLL_MS = 300;        // audio kept from before the speech onset
  const ONSET_MS = 120;           // voiced time needed to open a segment
  const END_SILENCE_MS = 700;     // silence that closes a segment
  const MIN_VOICED_MS = 350;      // shorter voiced bursts are coughs or clicks
  const MAX_SEGMENT_MS = 25000;   // keeps each upload small and responsive
  const CALIBRATION_MS = 500;     // ambient noise measured before listening starts
  const MIN_THRESHOLD = 0.012;

  // Audio worklet: forwards the raw microphone samples in blocks of 2048.
  const GRAB = `
    class Grab extends AudioWorkletProcessor {
      constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; }
      process(inputs) {
        const ch = inputs[0] && inputs[0][0];
        if (!ch) return true;
        let i = 0;
        while (i < ch.length) {
          const take = Math.min(ch.length - i, this.buf.length - this.n);
          this.buf.set(ch.subarray(i, i + take), this.n);
          this.n += take; i += take;
          if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
        }
        return true;
      }
    }
    registerProcessor('grab', Grab);`;

  let baseUrl = '';

  function configure(url) {
    baseUrl = String(url || '').trim().replace(/\/+$/, '');
  }

  function isConfigured() {
    return baseUrl !== '';
  }

  async function call(path, init, timeoutMs) {
    if (!baseUrl) {
      const err = new Error('not_configured');
      err.code = 'not_configured';
      throw err;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs || 30000);
    try {
      const res = await fetch(baseUrl + path, { ...init, signal: controller.signal, credentials: 'omit' });
      let data = {};
      try { data = await res.json(); } catch (_) { /* empty or non-JSON body */ }
      if (!res.ok) {
        const err = new Error(data.message || ('HTTP ' + res.status));
        err.code = data.error || ('http_' + res.status);
        err.status = res.status;
        throw err;
      }
      return data;
    } catch (err) {
      if (err.name === 'AbortError') {
        const e = new Error('timeout');
        e.code = 'timeout';
        throw e;
      }
      if (!err.code) err.code = 'network';
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  const health = () => call('/api/health', { method: 'GET' }, 8000);

  // blob: WAV (16 kHz, mono, 16-bit). Returns { text, language, probability }.
  const transcribe = (blob) =>
    call('/api/transcribe', { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: blob }, 45000);

  // source: 'auto' or an ISO 639-1 code. Returns { translation, source, engine }.
  const translate = (text, source, target) =>
    call('/api/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, source, target }),
    }, 30000);

  function resample(input, fromRate) {
    if (fromRate === TARGET_RATE) return input;
    const ratio = fromRate / TARGET_RATE;
    const length = Math.floor(input.length / ratio);
    const out = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      const pos = i * ratio;
      const i0 = Math.floor(pos);
      const i1 = Math.min(i0 + 1, input.length - 1);
      const frac = pos - i0;
      out[i] = input[i0] * (1 - frac) + input[i1] * frac;
    }
    return out;
  }

  function encodeWav(samples) {
    const buffer = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(buffer);
    const write = (offset, text) => {
      for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };
    write(0, 'RIFF');
    view.setUint32(4, 36 + samples.length * 2, true);
    write(8, 'WAVE');
    write(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);               // PCM
    view.setUint16(22, 1, true);               // mono
    view.setUint32(24, TARGET_RATE, true);
    view.setUint32(28, TARGET_RATE * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    write(36, 'data');
    view.setUint32(40, samples.length * 2, true);
    let offset = 44;
    for (let i = 0; i < samples.length; i++, offset += 2) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Blob([buffer], { type: 'audio/wav' });
  }

  class SegmentRecorder {
    constructor(handlers) {
      const h = handlers || {};
      this.onSegment = h.onSegment || (() => {});  // (wavBlob, { durationMs, voicedMs })
      this.onLevel = h.onLevel || (() => {});      // 0..1, for the mic meter
      this.onState = h.onState || (() => {});      // 'calibrating' | 'listening' | 'speaking' | 'stopped'
      this.active = false;
      this.stream = null;
      this.ctx = null;
      this.floor = null;   // ambient noise level, learned during calibration
      this.muted = false;  // true while the page plays speech: incoming audio is ignored
      this.calibMs = 0;
      this._reset();
    }

    _reset() {
      this.inSpeech = false;
      this.pre = [];
      this.preMs = 0;
      this.chunks = [];
      this.total = 0;
      this.onsetMs = 0;
      this.voicedMs = 0;
      this.silentMs = 0;
      this.segMs = 0;
    }

    // existingStream is optional: the call uses the same microphone track as the call audio.
    async start(existingStream) {
      if (this.active) return;
      this.active = true;
      this.floor = null;
      this.calibMs = 0;
      try {
        // نُنشئ سياق الصوت داخل نقرة المستخدم نفسها، فـiOS يرفض تشغيله لاحقًا
        const Ctx = window.AudioContext || window.webkitAudioContext;
        this.ctx = new Ctx();
        this.ownStream = !existingStream;
        this.stream = existingStream || await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        if (this.ctx.state === 'suspended') await this.ctx.resume();
        const url = URL.createObjectURL(new Blob([GRAB], { type: 'application/javascript' }));
        try {
          await this.ctx.audioWorklet.addModule(url);
        } finally {
          URL.revokeObjectURL(url);
        }
        if (!this.active) { // stop() was called while we were starting
          this._teardown();
          return;
        }
        this.source = this.ctx.createMediaStreamSource(this.stream);
        this.node = new AudioWorkletNode(this.ctx, 'grab');
        this.mute = this.ctx.createGain();
        this.mute.gain.value = 0; // the worklet must be pulled by the graph, but nothing is heard
        this.node.port.onmessage = (e) => this._block(e.data);
        this.source.connect(this.node);
        this.node.connect(this.mute).connect(this.ctx.destination);
        this.onState('calibrating');
      } catch (err) {
        this.active = false;
        this._teardown();
        throw err;
      }
    }

    _block(samples) {
      if (!this.active || !this.ctx || this.muted) return;
      let sum = 0;
      for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
      const rms = Math.sqrt(sum / samples.length);
      const dt = (samples.length / this.ctx.sampleRate) * 1000;
      this.onLevel(Math.min(1, rms * 5));

      if (this.calibMs < CALIBRATION_MS) {
        this.calibMs += dt;
        this.floor = this.floor == null ? rms : this.floor * 0.9 + rms * 0.1;
        if (this.calibMs >= CALIBRATION_MS) this.onState('listening');
        return;
      }

      if (!this.inSpeech) {
        this.floor = this.floor == null ? rms : this.floor * 0.98 + rms * 0.02; // follow slow changes in background noise
        this.pre.push({ samples, dt });
        this.preMs += dt;
        while (this.preMs > PRE_ROLL_MS && this.pre.length > 1) this.preMs -= this.pre.shift().dt;

        const threshold = Math.max(MIN_THRESHOLD, this.floor * 3);
        this.onsetMs = rms > threshold ? this.onsetMs + dt : 0;
        if (this.onsetMs >= ONSET_MS) {
          this.inSpeech = true;
          this.chunks = this.pre.map((p) => p.samples);
          this.total = this.chunks.reduce((n, c) => n + c.length, 0);
          this.segMs = this.preMs;
          this.voicedMs = this.onsetMs;
          this.silentMs = 0;
          this.pre = [];
          this.preMs = 0;
          this.onState('speaking');
        }
        return;
      }

      const threshold = Math.max(MIN_THRESHOLD, this.floor * 3);
      this.chunks.push(samples);
      this.total += samples.length;
      this.segMs += dt;
      if (rms > threshold * 0.6) { // hysteresis keeps the segment open between words
        this.silentMs = 0;
        this.voicedMs += dt;
      } else {
        this.silentMs += dt;
      }
      if (this.silentMs >= END_SILENCE_MS || this.segMs >= MAX_SEGMENT_MS) this._finish();
    }

    _finish() {
      const { chunks, total, voicedMs, segMs } = this;
      this._reset();
      this.onState('listening');
      if (voicedMs < MIN_VOICED_MS || total === 0) return;
      const merged = new Float32Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.length;
      }
      const pcm = resample(merged, this.ctx.sampleRate);
      this.onSegment(encodeWav(pcm), { durationMs: Math.round(segMs), voicedMs: Math.round(voicedMs) });
    }

    // إيقاف مؤقت دون إغلاق الميكروفون: أثناء تشغيل الترجمة يُتجاهل الصوت كليًا
    pause() {
      this.muted = true;
      this._reset();
    }

    resume() {
      this.muted = false;
      this._reset();
    }

    async stop() {
      if (!this.active) return;
      if (this.inSpeech && this.voicedMs >= MIN_VOICED_MS) this._finish();
      this.active = false;
      this._teardown();
      this.onState('stopped');
    }

    _teardown() {
      try { if (this.node) { this.node.port.onmessage = null; this.node.disconnect(); } } catch (_) {}
      try { if (this.source) this.source.disconnect(); } catch (_) {}
      try { if (this.mute) this.mute.disconnect(); } catch (_) {}
      if (this.ownStream && this.stream) this.stream.getTracks().forEach((t) => t.stop());
      if (this.ctx) this.ctx.close().catch(() => {});
      this.stream = null;
      this.ctx = null;
      this.node = null;
      this.source = null;
      this.mute = null;
      this._reset();
    }
  }

  window.CloudInterp = {
    configure,
    isConfigured,
    health,
    transcribe,
    translate,
    SegmentRecorder,
    encodeWav,      // exposed for tests
    resample,
  };
})();
