// Stamp sounds, made live with Web Audio (no sound files), like printmaking:
//   loading — while the stamp is held on a square: one pencil drawing continuously in loops, never lifting.
//             The paper grain runs without a break, and the hand's movement makes its pitch and loudness
//             sway (at two slightly different speeds, so it never repeats like a machine).
//   lifting — when the stamp leaves the page: the print peeling off the block. A tacky crackle that
//             quickens and rises as the paper comes away, then a soft papery flap.
//   inked   — when the stamp is inked from the design box: juicy and wet, a squelch, glossy ink blups and a
//             sticky pull as it comes away.
//   appear  — when the drawing shows up on the wall: a bit of magic. Sparkles climbing a sweet scale,
//             blooming into a soft bell chord with a shimmering, airy tail.

const LOUDNESS = 1.8;
const HOLD = 1.0; // seconds the stamp is held before it counts (loading sounds build over it)

function makeBuffers(ctx) {
  const sr = ctx.sampleRate, n = Math.round(sr * 3);
  // Paper grain: white noise leaning a little low, with a fibrous flicker
  const grain = ctx.createBuffer(1, n, sr), g = grain.getChannelData(0);
  let lp = 0, env = 0.7, target = 0.7, peak = 0;
  for (let i = 0; i < n; i++) {
    if (i % Math.round(sr / 120) === 0) target = 0.55 + Math.random() * 0.45;
    env += (target - env) * 0.005;
    const w = Math.random() * 2 - 1;
    lp += (w - lp) * 0.15;
    g[i] = (0.7 * w + 0.8 * lp) * env;
    peak = Math.max(peak, Math.abs(g[i]));
  }
  for (let i = 0; i < n; i++) g[i] /= peak;
  // Tack: dense tiny crackles, like ink or paper fibres letting go one by one
  const tack = ctx.createBuffer(1, n, sr), c = tack.getChannelData(0);
  for (let i = 0; i < n; i++) {
    if (Math.random() < 0.006) {
      const len = 8 + Math.random() * 40, amp = 0.2 + Math.random() * 0.8;
      for (let k = 0; k < len && i + k < n; k++) c[i + k] += (Math.random() * 2 - 1) * amp * Math.exp(-k / (len / 3));
    }
  }
  return { grain, tack };
}

export function createStampSound() {
  let ctx = null, master = null, bufs = null, vol = 0.7;
  let loading = null; // the loading sound playing now: { out, nodes, timer }

  function ensure() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return false;
      ctx = new AC();
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -16; comp.ratio.value = 4;
      master = ctx.createGain();
      master.gain.value = vol * LOUDNESS;
      master.connect(comp).connect(ctx.destination);
      bufs = makeBuffers(ctx);
    }
    if (ctx.state !== 'running') ctx.resume().catch(() => {});
    return true;
  }

  // ---------- building blocks ----------
  const rnd = (a, b) => a + Math.random() * (b - a);
  const envelope = (param, t, peak, attack, decay) => {
    param.setValueAtTime(0.0001, t);
    param.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + attack);
    param.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  };
  // A one-off burst of noise through a filter
  function noise(t, dur, out, { buf = 'grain', type = 'bandpass', f = 2000, f2 = null, q = 1, peak = 0.5, attack = 0.01, rate = 1, rate2 = null } = {}) {
    const src = ctx.createBufferSource();
    src.buffer = bufs[buf];
    src.playbackRate.setValueAtTime(rate, t);
    if (rate2) src.playbackRate.exponentialRampToValueAtTime(rate2, t + dur);
    const fl = ctx.createBiquadFilter();
    fl.type = type; fl.Q.value = q;
    fl.frequency.setValueAtTime(f, t);
    if (f2) fl.frequency.exponentialRampToValueAtTime(f2, t + dur);
    const g = ctx.createGain();
    envelope(g.gain, t, peak, attack, Math.max(0.01, dur - attack));
    src.connect(fl).connect(g).connect(out);
    src.start(t, Math.random() * Math.max(0, bufs[buf].duration - dur - 0.1));
    src.stop(t + dur + 0.05);
  }
  // A one-off tone that fades out (bell-like with a soft attack)
  function tone(t, freq, out, { wave = 'sine', peak = 0.3, attack = 0.005, decay = 0.4, detune = 0 } = {}) {
    const o = ctx.createOscillator();
    o.type = wave; o.frequency.value = freq; o.detune.value = detune;
    const g = ctx.createGain();
    envelope(g.gain, t, peak, attack, decay);
    o.connect(g).connect(out);
    o.start(t);
    o.stop(t + attack + decay + 0.05);
  }

  // Pieces of a continuous sound (they run until the loading sound stops)
  function loopNoise(buf, rate = 1) {
    const s = ctx.createBufferSource();
    s.buffer = bufs[buf]; s.loop = true; s.playbackRate.value = rate;
    s.start(ctx.currentTime, Math.random() * bufs[buf].duration);
    return s;
  }
  function filter(type, f, q = 1) { const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q; return b; }
  function gain(v) { const g = ctx.createGain(); g.gain.value = v; return g; }
  function osc(type, f) { const o = ctx.createOscillator(); o.type = type; o.frequency.value = f; o.start(); return o; }
  // A slow wobble added onto a setting (hand movement, roller texture…)
  function wobble(param, rate, depth, nodes) {
    const o = osc('sine', rate), g = gain(depth);
    o.connect(g).connect(param);
    nodes.push(o);
    return o;
  }

  // ---------- the styles ----------
  // load(t, out, nodes): start the continuous loading sound (push every source into nodes so it can stop)
  // lift(t, out): the one sound when the stamp leaves the page
  const STYLES = {
    pencil: {
      load(t, out, nodes) {
        // One pencil, drawing without lifting: the grain runs continuously, and the hand's loops make the
        // pitch and loudness sway (two slightly different speeds, so it never repeats like a machine)
        const src = loopNoise('grain', 1);
        const bp = filter('bandpass', 2900, 0.9), hp = filter('highpass', 500), g = gain(0.75);
        src.connect(bp).connect(hp).connect(g).connect(out);
        wobble(bp.frequency, 2.1, 650, nodes); wobble(bp.frequency, 3.4, 300, nodes);
        wobble(g.gain, 2.1, 0.22, nodes); wobble(g.gain, 0.9, 0.1, nodes);
        // the graphite's fine scratch on the paper's tooth
        const tk = loopNoise('tack', 0.9), th = filter('highpass', 3000), tg = gain(0.12);
        tk.connect(th).connect(tg).connect(out);
        nodes.push(src, tk);
      },
      lift(t, out) { peel(t, out); },
    },

  };

  // The drawing appearing on the wall: sparkles run up a pentatonic scale (any of its notes sound sweet
  // together), then a soft bell chord blooms with a shimmering tail and a breath of air
  function magic(t, out) {
    const PENTA = [0, 2, 4, 7, 9];
    const hz = (i) => 784 * Math.pow(2, (PENTA[i % 5] + 12 * Math.floor(i / 5)) / 12); // from G5 upwards
    for (let k = 0; k < 8; k++) {
      const tk = t + k * 0.045 + rnd(0, 0.01);
      tone(tk, hz(k), out, { peak: 0.09 + k * 0.008, attack: 0.004, decay: 0.35, detune: rnd(-6, 6) });
      tone(tk, hz(k) * 2.01, out, { wave: 'triangle', peak: 0.025, attack: 0.004, decay: 0.18 });
    }
    const tb = t + 0.36;
    for (const [f, v] of [[523.3, 0.13], [659.3, 0.1], [784, 0.1], [1046.5, 0.08], [1568, 0.05]]) {
      tone(tb, f, out, { peak: v, attack: 0.02, decay: 1.8, detune: rnd(-5, 5) });
      tone(tb, f * 2.76, out, { peak: v * 0.18, attack: 0.01, decay: 0.7 }); // a bell's bright overtone
    }
    for (let k = 0; k < 6; k++) tone(tb + 0.15 + k * 0.12 + rnd(0, 0.05), hz(5 + Math.floor(rnd(0, 6))), out, { peak: 0.035, decay: 0.5 }); // shimmer
    noise(t + 0.1, 1.2, out, { type: 'highpass', f: 6500, peak: 0.08, attack: 0.4 }); // a breath of air
  }

  // The print peeling off the block: a tacky crackle quickening and rising, then a soft papery flap
  function peel(t, out) {
    const dur = rnd(0.55, 0.7);
    noise(t, dur, out, { buf: 'tack', f: 900, f2: 4200, q: 0.8, peak: 2, attack: dur * 0.35, rate: 0.6, rate2: 1.8 });
    noise(t, dur, out, { type: 'lowpass', f: 1200, f2: 5000, peak: 0.4, attack: dur * 0.5 });
    noise(t + dur, 0.12, out, { type: 'lowpass', f: 700, peak: 1.4, attack: 0.012 });
  }

  // Inking the stamp: juicy and wet. A squelch as the stamp sinks into the ink (a low, resonant swish
  // sweeping down), a few glossy blups of ink bubbles, and a sticky, tacky pull as it lifts away
  function blup(t, f0, f1, out, peak, len) {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(f1, t + len);
    envelope(g.gain, t, peak, 0.006, len);
    o.connect(g).connect(out);
    o.start(t); o.stop(t + len + 0.05);
  }
  function ink(t, out) {
    // the squelch: wet noise through a tight, ringing band that slides down (thick ink being pressed)
    noise(t, 0.32, out, { type: 'bandpass', f: 1400, f2: 320, q: 4.5, peak: 2.4, attack: 0.03 });
    noise(t, 0.28, out, { type: 'lowpass', f: 900, f2: 300, q: 0.7, peak: 0.6, attack: 0.02 });
    // glossy bubbles popping in the ink, rising in pitch like little blups
    const at = [0.05, 0.14, 0.21, 0.33];
    at.forEach((dt, k) => blup(t + dt + rnd(0, 0.02), rnd(160, 240) * (1 + k * 0.12), rnd(380, 560) * (1 + k * 0.1), out, 0.5 - k * 0.07, rnd(0.05, 0.08)));
    // the tacky pull as it comes away: a short sticky crackle and a soft smack
    noise(t + 0.34, 0.22, out, { buf: 'tack', f: 1600, f2: 3200, q: 0.8, peak: 1.3, attack: 0.04, rate: 0.8, rate2: 1.4 });
    blup(t + 0.52, 260, 120, out, 0.45, 0.07);
  }

  const ST = () => STYLES.pencil;

  return {
    // Browsers only allow sound after a click or key press on the page: call this from one
    unlock() { ensure(); },

    volume(v) {
      vol = Math.max(0, Math.min(1, v));
      if (master) master.gain.setTargetAtTime(vol * LOUDNESS, ctx.currentTime, 0.05);
    },

    // The loading sound: starts now, runs until stopSketch (or a few seconds, as a safety)
    startSketch() {
      if (vol <= 0 || !ensure() || loading) return;
      const t = ctx.currentTime;
      const out = ctx.createGain();
      out.gain.setValueAtTime(0.0001, t);
      out.gain.exponentialRampToValueAtTime(1, t + 0.06); // fade in, no click
      out.connect(master);
      const nodes = [];
      ST().load(t, out, nodes);
      loading = { out, nodes };
      loading.timer = setTimeout(() => this.stopSketch(), 4000);
    },

    stopSketch() {
      if (!loading || !ctx) return;
      const t = ctx.currentTime, { out, nodes, timer } = loading;
      clearTimeout(timer);
      out.gain.cancelScheduledValues(t);
      out.gain.setValueAtTime(out.gain.value, t);
      out.gain.setTargetAtTime(0, t, 0.035); // fade out, no click
      for (const n of nodes) { try { n.stop(t + 0.3); } catch {} }
      setTimeout(() => { try { out.disconnect(); } catch {} }, 500);
      loading = null;
    },

    // The lifting sound
    peel() {
      if (vol <= 0 || !ensure()) return;
      const out = ctx.createGain();
      out.connect(master);
      ST().lift(ctx.currentTime + 0.01, out);
      setTimeout(() => { try { out.disconnect(); } catch {} }, 1500);
    },

    // The drawing showing up on the wall
    appear(delay = 0) {
      if (vol <= 0 || !ensure()) return;
      const out = ctx.createGain();
      out.connect(master);
      magic(ctx.currentTime + 0.01 + delay, out);
      setTimeout(() => { try { out.disconnect(); } catch {} }, 3000 + delay * 1000);
    },
    // Inking the stamp from the design box
    inked() {
      if (vol <= 0 || !ensure()) return;
      const out = ctx.createGain();
      out.connect(master);
      ink(ctx.currentTime + 0.01, out);
      setTimeout(() => { try { out.disconnect(); } catch {} }, 1500);
    },
    // The print coming off the block as it appears on the wall: the peel, then the magic as its glow blooms
    printed() { this.peel(); this.appear(0.45); },

    // Hear the sounds without the stamp: loading for a second, then lifting, then appearing
    preview() {
      if (!ensure()) return;
      this.stopSketch();
      this.startSketch();
      clearTimeout(this._p1); clearTimeout(this._p2);
      // loading on the design box, inked; then loading on a box, printed
      clearTimeout(this._p3); clearTimeout(this._p4); clearTimeout(this._p5);
      this._p1 = setTimeout(() => this.stopSketch(), HOLD * 1000);
      this._p2 = setTimeout(() => this.inked(), HOLD * 1000 + 300);
      this._p3 = setTimeout(() => this.startSketch(), HOLD * 1000 + 1400);
      this._p4 = setTimeout(() => this.stopSketch(), HOLD * 2000 + 1400);
      this._p5 = setTimeout(() => this.printed(), HOLD * 2000 + 1700);
    },
  };
}
