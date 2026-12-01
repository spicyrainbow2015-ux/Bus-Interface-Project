// Wall music: each box on the wall plays a toy-piano chord in time with its drawing's glow, and loops with it.
//
// The output window gives each box's drawings turns: every turn, a bright wave spreads from the box's middle
// (reaching its edges about 0.9 s in, its corners about 1.3 s in), then the drawing glows and fades, and the
// next turn starts. This keeps the same clock (a box's turns run from when its first drawing arrived, one
// every "turn" seconds) and plays each box's phrase on the wave:
//   the chord rolled as the middle lights up, two bouncy hops as the wave spreads, the chord again softly
//   as it reaches the edges, and a little sparkle as it reaches the corners.
//
// The four chords are all built from one scale (D major pentatonic: D E F# A B), so wherever the boxes' loops
// overlap they sound good together. Box 1 to 4 play D, A, B minor and E (a gentle loop of four), up high
// where a toy piano tinkles.

const LOUDNESS = 1.3;
const hz = (n) => 440 * Math.pow(2, (n - 69) / 12); // MIDI note -> Hz

// Each box: its chord (MIDI notes, low to high), its two hop notes, and its sparkle note
const VOICES = [
  { chord: [66, 69, 74], hops: [78, 76], spark: 86 },     // D6/9: F#5 A5 D6 · hops F#6 E6 · sparkle D7
  { chord: [64, 69, 71, 76], hops: [81, 83], spark: 88 }, // A(sus2): E5 A5 B5 E6 · hops A6 B6 · sparkle E7
  { chord: [62, 66, 69, 71], hops: [74, 78], spark: 83 }, // Bm7: D5 F#5 A5 B5 · hops D6 F#6 · sparkle B6
  { chord: [64, 69, 71, 74], hops: [76, 71], spark: 81 }, // Esus (E A B D): E5 A5 B5 D6 · hops E6 B5 · sparkle A6
];
// When each part of the phrase plays, in seconds after the turn starts (matched to the wave)
const AT = { chord: 0.06, hop1: 0.42, hop2: 0.64, echo: 0.9, spark: 1.27 };

export function createWallMusic() {
  let ctx = null, master = null, wet = null, vol = 0.6, turn = 6;
  const boxes = new Map(); // box id -> { voice, epoch, count, next }
  let timer = 0;

  function ensure() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return false;
      ctx = new AC();
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -18; comp.ratio.value = 3;
      master = ctx.createGain();
      master.gain.value = vol * LOUDNESS;
      master.connect(comp).connect(ctx.destination);
      // a little room, so the four boxes blend into one space
      const len = Math.round(ctx.sampleRate * 2.2), ir = ctx.createBuffer(2, len, ctx.sampleRate);
      for (let ch = 0; ch < 2; ch++) { const d = ir.getChannelData(ch); for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3.5); }
      const conv = ctx.createConvolver(); conv.buffer = ir;
      wet = ctx.createGain(); wet.gain.value = 0.28;
      wet.connect(conv).connect(master);
    }
    if (ctx.state !== 'running') ctx.resume().catch(() => {});
    return true;
  }

  const env = (p, t, peak, a, d) => { p.setValueAtTime(0.0001, t); p.exponentialRampToValueAtTime(peak, t + a); p.exponentialRampToValueAtTime(0.0001, t + a + d); };
  function partial(t, f, out, peak, a, d, type = 'sine', detune = 0) {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type; o.frequency.value = f; o.detune.value = detune;
    env(g.gain, t, peak, a, d);
    o.connect(g).connect(out);
    o.start(t); o.stop(t + a + d + 0.05);
  }
  // A toy piano note: bright and tinkly (a struck metal rod), a touch out of tune, quick to die away
  function toy(t, n, out, peak) {
    const f = hz(n);
    partial(t, f, out, peak, 0.002, 0.55, 'triangle');
    partial(t, f, out, peak * 0.4, 0.002, 0.8, 'sine', 9);
    partial(t, f * 3.01, out, peak * 0.22, 0.001, 0.12);
    partial(t, f * 4.18, out, peak * 0.1, 0.001, 0.06);
  }
  function chord(t, notes, out, peak) {
    notes.forEach((n, k) => toy(t + k * 0.022, n, out, peak / Math.sqrt(notes.length))); // a quick roll, low to high
  }
  function phrase(t, v, out) {
    chord(t + AT.chord, v.chord, out, 0.2);
    toy(t + AT.hop1, v.hops[0], out, 0.1);
    toy(t + AT.hop2, v.hops[1], out, 0.09);
    chord(t + AT.echo, v.chord, out, 0.09);
    toy(t + AT.spark, v.spark, out, 0.05);
  }
  function boxOut(pan) {
    const g = ctx.createGain(), p = ctx.createStereoPanner ? ctx.createStereoPanner() : ctx.createGain();
    if (p.pan) p.pan.value = Math.max(-0.8, Math.min(0.8, pan));
    g.connect(p); p.connect(master); p.connect(wet);
    return g;
  }

  // Look a little ahead and schedule each box's next turn exactly on time
  function schedule() {
    if (!ctx || !boxes.size || vol <= 0) return;
    const nowP = performance.now() / 1000, nowA = ctx.currentTime;
    for (const b of boxes.values()) {
      while (b.next < nowP + 0.3) {
        if (b.next >= nowP - 0.05) phrase(nowA + (b.next - nowP), VOICES[b.voice % VOICES.length], b.out);
        b.next += turn;
      }
    }
  }

  return {
    unlock() { ensure(); },
    volume(v) {
      vol = Math.max(0, Math.min(1, v));
      if (master) master.gain.setTargetAtTime(vol * LOUDNESS, ctx.currentTime, 0.05);
    },
    // A new turn length: keep each box's clock, like the output does
    setTurn(seconds) {
      turn = Math.max(1, seconds);
      const now = performance.now() / 1000;
      for (const b of boxes.values()) b.next = b.epoch + Math.ceil((now - b.epoch) / turn) * turn;
    },
    // A drawing went up in a box (voice: which of the four chords; pan: -1 left .. 1 right). Same clock as
    // the output window: the newest drawing's turn starts now, and a box's turns keep that rhythm.
    add(boxId, voice, pan = 0) {
      if (!ensure()) return;
      const now = performance.now() / 1000;
      let b = boxes.get(boxId);
      if (!b) { b = { voice, count: 0, out: boxOut(pan) }; boxes.set(boxId, b); }
      b.count++;
      b.epoch = now - (b.count - 1) * turn;
      b.next = now; // this turn starts now (earlier turns are already past)
      if (!timer) timer = setInterval(schedule, 60);
      schedule();
    },
    clear() {
      boxes.clear();
      clearInterval(timer); timer = 0;
    },
  };
}
