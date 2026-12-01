// Brush textures for drawings read from paper.
// The ink in a box is thinned down to its centre lines, traced into strokes, and each stroke is redrawn
// with one of the phone's textured brushes (picked at random), so a pencil line becomes spray, hatching,
// ripples, dots or triangles. Done once per square when it's sent, so it costs nothing while waiting.
import { createStroke } from './brushes.js';

const TEXTURES = ['spray', 'hatch', 'ripple', 'polka', 'tri'];

// unit: [u, v, u, v, ...] ink positions in the box (0..1). aspect: the box's width ÷ height.
// Returns { pts: [u, v, r, g, b, ...] } in the same 0..1 space.
export function texturize(unit, aspect, color, opts = {}) {
  const W = opts.width || 300;
  const H = Math.max(40, Math.round(W / Math.max(0.2, aspect)));
  // 1. The ink on a grid, with 1-pixel gaps closed
  const g = new Uint8Array(W * H);
  for (let k = 0; k < unit.length; k += 2) {
    const x = Math.min(W - 1, Math.max(0, Math.floor(unit[k] * W))), y = Math.min(H - 1, Math.max(0, Math.floor(unit[k + 1] * H)));
    g[y * W + x] = 1;
  }
  const grid = new Uint8Array(W * H);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x;
    if (g[i] || g[i - 1] || g[i + 1] || g[i - W] || g[i + W]) grid[i] = 1;
  }
  // 2. Thin it to one-pixel centre lines (Zhang–Suen)
  thin(grid, W, H);
  // 3. Trace the centre lines into strokes
  const strokes = trace(grid, W, H).filter((s) => s.length >= 6);
  // 4. Redraw each stroke with a random textured brush
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const c = cv.getContext('2d');
  c.lineCap = 'round';
  // One texture for the whole square (picked at random, or given), so the pattern reads as one drawing
  const brush = opts.brush || TEXTURES[Math.floor(Math.random() * TEXTURES.length)];
  const size = Math.max(5, W * (brush === 'spray' ? 0.03 : 0.04));
  for (const s of strokes) {
    const st = createStroke({ brush, size: size * (0.9 + Math.random() * 0.2), color, mix: 0.35 });
    paint(c, st.begin(s[0]));
    for (let k = 1; k < s.length; k++) paint(c, st.move(s[k]));
  }
  // 5. Every painted pixel becomes a particle in its own colour
  const d = c.getImageData(0, 0, W, H).data;
  const out = [];
  const keep = brush === 'spray' ? 0.8 : 0.5;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const j = (y * W + x) * 4;
    if (d[j + 3] < 60) continue;
    if (Math.random() > keep) continue; // thinner: on the wall each particle glows, so a full fill would blur the pattern
    out.push((x + 0.5) / W, (y + 0.5) / H, d[j], d[j + 1], d[j + 2]);
  }
  return { pts: out, strokes: strokes.length, brush };
}

function paint(c, marks) {
  for (const m of marks) {
    if (m.t === 'd') {
      c.fillStyle = m.c; c.beginPath(); c.arc(m.x, m.y, m.r, 0, Math.PI * 2); c.fill();
    } else if (m.t === 'p') {
      c.fillStyle = m.c; c.beginPath();
      m.pts.forEach(([x, y], k) => (k ? c.lineTo(x, y) : c.moveTo(x, y)));
      c.closePath(); c.fill();
    } else {
      c.strokeStyle = m.c; c.lineWidth = m.w; c.beginPath(); c.moveTo(m.x1, m.y1); c.lineTo(m.x2, m.y2); c.stroke();
    }
  }
}

// Zhang–Suen thinning, in place
function thin(g, W, H) {
  const del = [];
  let changed = true;
  for (let pass = 0; changed && pass < 40; pass++) {
    changed = false;
    for (const step of [0, 1]) {
      del.length = 0;
      for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
        const i = y * W + x;
        if (!g[i]) continue;
        const p2 = g[i - W], p3 = g[i - W + 1], p4 = g[i + 1], p5 = g[i + W + 1], p6 = g[i + W], p7 = g[i + W - 1], p8 = g[i - 1], p9 = g[i - W - 1];
        const b = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
        if (b < 2 || b > 6) continue;
        const a = (!p2 && p3) + (!p3 && p4) + (!p4 && p5) + (!p5 && p6) + (!p6 && p7) + (!p7 && p8) + (!p8 && p9) + (!p9 && p2);
        if (a !== 1) continue;
        if (step === 0 ? (p2 && p4 && p6) || (p4 && p6 && p8) : (p2 && p4 && p8) || (p2 && p6 && p8)) continue;
        del.push(i);
      }
      if (del.length) changed = true;
      for (const i of del) g[i] = 0;
    }
  }
}

// Follow the one-pixel lines: start at line ends, then whatever is left (closed loops)
function trace(g, W, H) {
  const seen = new Uint8Array(W * H);
  const NB = [-W - 1, -W, -W + 1, -1, 1, W - 1, W, W + 1];
  const count = (i) => { let n = 0; for (const o of NB) if (g[i + o]) n++; return n; };
  const strokes = [];
  const walk = (start) => {
    const pts = [];
    let i = start;
    while (i >= 0) {
      seen[i] = 1;
      pts.push([i % W, (i / W) | 0]);
      let next = -1;
      for (const o of NB) { const j = i + o; if (g[j] && !seen[j]) { next = j; break; } }
      i = next;
    }
    // Every other point: smoother for the brushes, which follow the stroke's direction
    return pts.filter((_, k) => k % 2 === 0 || k === pts.length - 1);
  };
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x;
    if (g[i] && !seen[i] && count(i) === 1) strokes.push(walk(i));
  }
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x;
    if (g[i] && !seen[i]) strokes.push(walk(i));
  }
  return strokes;
}
