/**
 * Procedural Web Audio API synthesizer for realistic billiards sound effects.
 * Zero external audio assets required; velocity-reactive & clipping-safe.
 */

export class SoundEngine {
  constructor() {
    this.ctx = null;
    this.muted = localStorage.getItem('billiards_muted') === '1';
    this._noiseBuffer = null;
    this._lastBallHitMs = 0;
    this._lastRailHitMs = 0;
  }

  unlock() {
    if (this.muted) return;
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      this.ctx = new AudioCtx();
      this._createNoiseBuffer();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  setMuted(muted) {
    this.muted = !!muted;
    localStorage.setItem('billiards_muted', this.muted ? '1' : '0');
    if (!this.muted) this.unlock();
  }

  toggleMute() {
    this.setMuted(!this.muted);
    return this.muted;
  }

  _createNoiseBuffer() {
    if (!this.ctx) return;
    const sampleRate = this.ctx.sampleRate;
    const len = Math.floor(sampleRate * 0.25);
    const buf = this.ctx.createBuffer(1, len, sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    this._noiseBuffer = buf;
  }

  _ready() {
    if (this.muted) return false;
    if (!this.ctx) this.unlock();
    return !!(this.ctx && this.ctx.state === 'running');
  }

  /**
   * Leather cue-tip strike on cue ball.
   */
  playCueHit(power = 0.5) {
    if (!this._ready()) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const p = Math.max(0.08, Math.min(1, power));

    // Woody body thump
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(195 + p * 85, now);
    osc.frequency.exponentialRampToValueAtTime(68, now + 0.055);
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.28 * p + 0.06, now + 0.003);
    gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.065);
    osc.connect(gain).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.07);

    // Crisp leather tip click
    if (this._noiseBuffer) {
      const src = ctx.createBufferSource();
      src.buffer = this._noiseBuffer;
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(1400 + p * 900, now);
      filter.Q.setValueAtTime(2.0, now);
      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime(0.24 * p + 0.04, now);
      nGain.gain.exponentialRampToValueAtTime(0.001, now + 0.028);
      src.connect(filter).connect(nGain).connect(ctx.destination);
      src.start(now);
      src.stop(now + 0.032);
    }
  }

  /**
   * Phenolic resin ball-to-ball click/clack.
   */
  playBallHit(impact = 300) {
    if (!this._ready()) return;
    const nowMs = performance.now();
    if (nowMs - this._lastBallHitMs < 14) return;
    this._lastBallHitMs = nowMs;

    const ctx = this.ctx;
    const now = ctx.currentTime;
    const intensity = Math.max(0.06, Math.min(1, impact / 850));

    // High resonant phenolic harmonics
    const freqs = [1920, 3480, 5260];
    const weights = [0.55, 0.32, 0.16];
    const pitchJitter = 0.97 + Math.random() * 0.06;

    for (let i = 0; i < freqs.length; i++) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = i === 0 ? 'sine' : 'triangle';
      osc.frequency.setValueAtTime(freqs[i] * pitchJitter, now);
      osc.frequency.exponentialRampToValueAtTime(freqs[i] * 0.88 * pitchJitter, now + 0.022);

      const amp = (0.28 * intensity + 0.025) * weights[i];
      gain.gain.setValueAtTime(0.0005, now);
      gain.gain.linearRampToValueAtTime(amp, now + 0.0012);
      gain.gain.exponentialRampToValueAtTime(0.0004, now + (i === 0 ? 0.032 : 0.018));

      osc.connect(gain).connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.038);
    }

    // Short sharp impact transient
    if (this._noiseBuffer) {
      const src = ctx.createBufferSource();
      src.buffer = this._noiseBuffer;
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.setValueAtTime(2200, now);
      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime(0.16 * intensity, now);
      nGain.gain.exponentialRampToValueAtTime(0.001, now + 0.012);
      src.connect(hp).connect(nGain).connect(ctx.destination);
      src.start(now);
      src.stop(now + 0.015);
    }
  }

  /**
   * Muted rubber rail cushion bounce.
   */
  playRailHit(impact = 200) {
    if (!this._ready()) return;
    const nowMs = performance.now();
    if (nowMs - this._lastRailHitMs < 24) return;
    this._lastRailHitMs = nowMs;

    const ctx = this.ctx;
    const now = ctx.currentTime;
    const intensity = Math.max(0.08, Math.min(1, impact / 650));

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(125 + intensity * 40, now);
    osc.frequency.exponentialRampToValueAtTime(48, now + 0.075);

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.24 * intensity + 0.02, now + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.085);

    osc.connect(gain).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.09);
  }

  /**
   * Ball dropping into leather pocket basket.
   */
  playPocketDrop() {
    if (!this._ready()) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;

    const taps = [
      { delay: 0.0, freq: 240, amp: 0.20 },
      { delay: 0.065, freq: 165, amp: 0.16 },
      { delay: 0.135, freq: 118, amp: 0.11 },
    ];
    for (const tap of taps) {
      const t = now + tap.delay;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(tap.freq, t);
      osc.frequency.exponentialRampToValueAtTime(tap.freq * 0.55, t + 0.055);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(tap.amp, t + 0.004);
      gain.gain.exponentialRampToValueAtTime(0.0008, t + 0.065);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.07);
    }
  }

  playTurnDing() {
    if (!this._ready()) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, now);
    osc.frequency.setValueAtTime(880, now + 0.075);
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.09, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.28);
    osc.connect(gain).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.3);
  }

  playFoul() {
    if (!this._ready()) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const notes = [280, 210];
    notes.forEach((f, idx) => {
      const t = now + idx * 0.11;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(750, t);
      osc.frequency.setValueAtTime(f, t);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(0.08, t + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0008, t + 0.16);
      osc.connect(lp).connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.17);
    });
  }

  playWin() {
    if (!this._ready()) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((f, idx) => {
      const t = now + idx * 0.095;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(f, t);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(0.11, t + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0008, t + 0.42);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.44);
    });
  }

  playChatPing() {
    if (!this._ready()) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(740, now);
    osc.frequency.exponentialRampToValueAtTime(980, now + 0.06);
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.05, now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.12);
    osc.connect(gain).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.13);
  }
}
