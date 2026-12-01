// Stamp sounds, like printmaking, made live with Web Audio (no sound files).
//
//  sketch — while the stamp is held on a square: a pencil scribbling back and forth on paper. Short
//           strokes of paper-grain noise, each a little different in length, pitch and loudness, with
//           the tip catching on the paper's tooth.
//  peel   — when the stamp leaves the page: the tacky sound of a print being peeled off the block. A
//           crackling tear that quickens and rises in pitch, then lets go with a soft papery flap.

const LOUDNESS = 1.8;

function makeBuffers(ctx) {
  const sr = ctx.sampleRate, n = Math.round(sr * 2);
  // Paper grain: white noise leaning a little low, with a fibrous flicker
  const grain = ctx.createBuffer(1, n, sr), g = grain.getChannelData(0);
  let lp = 0, env = 0.7, target = 0.7, peak = 0;
  for (let i = 0; i < n; i++) {
    if (i % Math.round(sr / 120) === 0) target = 0.4 + Math.random() * 0.6;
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
  let sketch = null; // the scribbling playing now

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

  // One pencil stroke: a burst of grain through a moving band, with the tip catching now and then
  function stroke(t, len, out) {
    const src = ctx.createBufferSource();
    src.buffer = bufs.grain;
    src.playbackRate.value = 0.9 + Math.random() * 0.35;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass'; bp.Q.value = 1.1;
    const f0 = 2600 + Math.random() * 1400;
    // the pencil speeds up mid-stroke and slows at the turn: the pitch follows
    bp.frequency.setValueAtTime(f0 * 0.8, t);
    bp.frequency.linearRampToValueAtTime(f0 * 1.15, t + len * 0.5);
    bp.frequency.linearRampToValueAtTime(f0 * 0.85, t + len);
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 600;
    const g = ctx.createGain();
    const peak = 0.6 + Math.random() * 0.45;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + len * 0.25);
    g.gain.exponentialRampToValueAtTime(peak * 0.6, t + len * 0.75);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    src.connect(bp).connect(hp).connect(g).connect(out);
    src.start(t, Math.random() * (bufs.grain.duration - len - 0.05));
    src.stop(t + len + 0.02);
    // the tip catching on the paper's tooth
    if (Math.random() < 0.7) {
      const tk = ctx.createBufferSource();
      tk.buffer = bufs.tack;
      const tg = ctx.createGain();
      tg.gain.setValueAtTime(0.0001, t);
      tg.gain.exponentialRampToValueAtTime(0.18, t + len * 0.3);
      tg.gain.exponentialRampToValueAtTime(0.0001, t + len);
      const th = ctx.createBiquadFilter(); th.type = 'highpass'; th.frequency.value = 2500;
      tk.connect(th).connect(tg).connect(out);
      tk.start(t, Math.random() * (bufs.tack.duration - len - 0.05));
      tk.stop(t + len + 0.02);
    }
  }

  return {
    // Browsers only allow sound after a click or key press on the page: call this from one
    unlock() { ensure(); },

    volume(v) {
      vol = Math.max(0, Math.min(1, v));
      if (master) master.gain.setTargetAtTime(vol * LOUDNESS, ctx.currentTime, 0.05);
    },

    // Scribbling, until stopSketch (or a few seconds, as a safety)
    startSketch() {
      if (vol <= 0 || !ensure() || sketch) return;
      const out = ctx.createGain();
      out.gain.value = 1;
      const pan = ctx.createStereoPanner ? ctx.createStereoPanner() : ctx.createGain();
      out.connect(pan).connect(master);
      sketch = { out, until: ctx.currentTime + 4, timer: 0, next: ctx.currentTime + 0.02, pan };
      const plan = () => {
        if (!sketch) return;
        // keep about a quarter second of strokes scheduled ahead
        while (sketch.next < ctx.currentTime + 0.25 && sketch.next < sketch.until) {
          const len = 0.07 + Math.random() * 0.09;
          stroke(sketch.next, len, out);
          if (pan.pan) pan.pan.setValueAtTime((Math.random() * 2 - 1) * 0.25, sketch.next);
          sketch.next += len * (0.85 + Math.random() * 0.25);
        }
        if (ctx.currentTime < sketch.until) sketch.timer = setTimeout(plan, 80);
      };
      plan();
    },

    stopSketch() {
      if (!sketch || !ctx) return;
      const t = ctx.currentTime;
      clearTimeout(sketch.timer);
      sketch.out.gain.setTargetAtTime(0, t, 0.04);
      const out = sketch.out;
      setTimeout(() => { try { out.disconnect(); } catch {} }, 600);
      sketch = null;
    },

    // The print peeling off the block
    peel() {
      if (vol <= 0 || !ensure()) return;
      const t = ctx.currentTime, dur = 0.55 + Math.random() * 0.15;
      const out = ctx.createGain();
      out.connect(master);
      // Tacky crackle: quickening and rising as it comes away
      const tk = ctx.createBufferSource();
      tk.buffer = bufs.tack;
      tk.playbackRate.setValueAtTime(0.6, t);
      tk.playbackRate.exponentialRampToValueAtTime(1.8, t + dur);
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass'; bp.Q.value = 0.8;
      bp.frequency.setValueAtTime(900, t);
      bp.frequency.exponentialRampToValueAtTime(4200, t + dur);
      const tg = ctx.createGain();
      tg.gain.setValueAtTime(0.0001, t);
      tg.gain.exponentialRampToValueAtTime(1.1, t + dur * 0.35);
      tg.gain.exponentialRampToValueAtTime(0.7, t + dur * 0.8);
      tg.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.05);
      tk.connect(bp).connect(tg).connect(out);
      tk.start(t, Math.random() * (bufs.tack.duration - dur - 0.1));
      tk.stop(t + dur + 0.1);
      // A soft sticky hiss underneath
      const gr = ctx.createBufferSource();
      gr.buffer = bufs.grain;
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(1200, t);
      lp.frequency.exponentialRampToValueAtTime(5000, t + dur);
      const gg = ctx.createGain();
      gg.gain.setValueAtTime(0.0001, t);
      gg.gain.exponentialRampToValueAtTime(0.22, t + dur * 0.5);
      gg.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.05);
      gr.connect(lp).connect(gg).connect(out);
      gr.start(t, Math.random() * (bufs.grain.duration - dur - 0.1));
      gr.stop(t + dur + 0.1);
      // Letting go: a soft papery flap
      const fl = ctx.createBufferSource();
      fl.buffer = bufs.grain;
      const fb = ctx.createBiquadFilter(); fb.type = 'lowpass'; fb.frequency.value = 700;
      const fg = ctx.createGain();
      const t2 = t + dur;
      fg.gain.setValueAtTime(0.0001, t2);
      fg.gain.exponentialRampToValueAtTime(0.9, t2 + 0.012);
      fg.gain.exponentialRampToValueAtTime(0.0001, t2 + 0.12);
      fl.connect(fb).connect(fg).connect(out);
      fl.start(t2, Math.random() * (bufs.grain.duration - 0.2));
      fl.stop(t2 + 0.15);
      setTimeout(() => { try { out.disconnect(); } catch {} }, (dur + 0.5) * 1000);
    },
  };
}
