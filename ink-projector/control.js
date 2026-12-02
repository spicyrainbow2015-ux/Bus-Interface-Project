import { detectPaper, warpQuad, extractInk, addFaintLines, makeInkBuffers, outlineFromImage, solveHomography } from './vision.js?v=3';
import { createSim } from './sim.js';
import { BRUSHES, createStroke } from './brushes.js';
import { createBrushSound } from './brushsound.js';
import { texturize } from './texture.js?v=5';
import { createStampSound } from './stampsound.js?v=12';

const $ = (id) => document.getElementById(id);
const CH = new BroadcastChannel('ink-projector-v1');
const STORE_KEY = 'inkProjector.settings';

const DEFAULTS = {
  source: 'sim', mirror: false, paper: 'a4', rotation: 0,
  outlineOn: false, outlineSrc: 'door', outlineMode: 'photo', outlineDetail: 0.4,
  drawLimit: 'shape', guideOpacity: 0.55, outlineOut: true, outlineGlow: 0.45,
  padColor: '#17171d', padSize: 6, padBrush: 'pen', padMix: 0.35, drawSound: 0.6, mapGuides: false,
  threshold: 0.38, hold: 0.4, margin: 0.03, density: 0.7, ignoreSkin: true, waitStill: true,
  colorMode: 'ink', motion: 0.5, wisps: 0.3, glow: 0.6, trails: 0.55, brightness: 0.8, pulse: 0.4,
  fade: 3, size: '1', showFrame: false, showQr: true, autoApprove: true, drawTime: 4, partFit: 'fill',
  camCapture: 'live', sheetTexture: false, stampSound: 0.7, stampAction: 'design', printSize: 0.25, printDrift: 0.4, sheetTurn: 6, sheetClearAfter: 30, faintLines: 0.6, sheetTrigger: 'button', sheetBoxMode: 'auto', sheetBoxes: null,
};
const OUTPUT_KEYS = ['colorMode', 'motion', 'wisps', 'glow', 'pulse', 'trails', 'brightness', 'fade', 'size', 'showFrame', 'outlineGlow', 'padBrush', 'padSize', 'drawSound', 'sheetTurn', 'printDrift'];
const OUTLINE_KEYS = ['outlineOn', 'outlineSrc', 'outlineMode', 'outlineDetail'];
const PAPER_RATIO = { a4: 1.4142, letter: 1.2941, square: 1 };
const LONG_SIDE = 480;
const PHOTO_LONG_SIDE = 800; // photo submissions get more detail, since each fills only part of the doorway
const isPad = () => S.source === 'draw' || S.source === 'photos' || S.source === 'phones';
const drawsLive = () => S.source === 'draw' || S.source === 'phones'; // strokes are drawn as they happen
const sheetMode = () => !isPad() && S.camCapture === 'sheet'; // paper: capture the whole sheet once it's placed
const MAX_POINTS = 140000;
// The marker on the stamp's handle: a red dot by default (measured on the stamp), or a sticker you taught
const RED_DOT = { color: [181, 55, 43], contrast: 0.3, white: [0.351, 0.342, 184] };
const markerShape = () => (Array.isArray(S.stampColor) ? S.stampShape || 'star' : 'dot');

let S = { ...DEFAULTS };
try { Object.assign(S, JSON.parse(localStorage.getItem(STORE_KEY) || '{}')); } catch {}
if (!S.doorwayIntroduced) { S.outlineSrc = 'door'; S.outlineOn = true; S.doorwayIntroduced = true; }
if (S.padBrush === 'dots') S.padBrush = 'spray'; // Dots brush was folded into Spray
if (S.outlineSrc === 'boxes') S.outlineSrc = 'shapes'; // Two boxes became editable shapes
// The operator page now offers three inputs, and paper always goes the sheet + stamp way, through the boxes
// you mark, on your mapped shapes. Older saved choices fall back to that.
if (!S.redDotIntroduced) { // the stamp's marker is now a red dot: forget a sticker taught before (once)
  delete S.stampColor; delete S.stampContrast; delete S.stampWhite; delete S.stampShape; S.redDotIntroduced = true;
}
if (!['camera', 'phones', 'draw'].includes(S.source)) S.source = 'camera';
Object.assign(S, { camCapture: 'sheet', sheetTrigger: 'stamp', sheetBoxMode: 'mark', outlineOn: true, outlineSrc: 'shapes', drawLimit: 'shape' });
function save() { try { localStorage.setItem(STORE_KEY, JSON.stringify(S)); } catch {} }

// ---------- Elements ----------
const video = $('video');
const cam = $('cam'), camCtx = cam.getContext('2d');
const paperCv = $('paper'), paperCtx = paperCv.getContext('2d');
const inkCv = $('ink'), inkCtx = inkCv.getContext('2d');
const frame = document.createElement('canvas');
const fctx = frame.getContext('2d', { willReadFrequently: true });
const small = document.createElement('canvas');
const sctx = small.getContext('2d', { willReadFrequently: true });
const simCanvas = document.createElement('canvas');
const simCtx = simCanvas.getContext('2d');

// ---------- State ----------
let running = false;
let sim = null;
let photo = null;
let stream = null;
let frameData = null;

let corners = null;            // normalized TL, TR, BR, BL in camera space
let paperMode = 'auto';        // 'auto' | 'locked'
const FULL_VIEW = [[0, 0], [1, 0], [1, 1], [0, 1]];
const isFullView = () => !!corners && S.rotation % 4 === 0 && corners.every((c, k) => Math.abs(c[0] - FULL_VIEW[k][0]) + Math.abs(c[1] - FULL_VIEW[k][1]) < 0.001);
if (Array.isArray(S.paperFrame) && S.paperFrame.length === 4) { corners = S.paperFrame.map(([x, y]) => [x, y]); paperMode = 'locked'; } // the frame you set
// Paper + camera reads the whole camera view unless you frame the paper: the boxes (sticky notes, drawn
// boxes) are found in it directly, so the sheet's own edge doesn't need finding
else if (S.source === 'camera') { corners = FULL_VIEW.map(([x, y]) => [x, y]); paperMode = 'locked'; }
let paperSeen = false;
let candidate = null;
let stableSince = 0;
let autoLocked = false;        // locked by itself (unlocks on Clear) vs. by the operator (stays)

let rw = 0, rh = 0, rect = null, inkBuf = null, hold = null, committed = null, inkView = null;
let chunks = [];               // Float32Array chunks of [x, y, r, g, b] sent to the output
let pointCount = 0;
let lastInkCount = 0;
let awaiting = null;           // after Clear: wait until the old drawing leaves the camera
let lastClear = 0;

let frameNo = 0, lastProc = 0, fps = 30, fpsAcc = 0, fpsFrames = 0, fpsT = performance.now();
const outputs = new Map();     // id -> { preview, last }

// ---------- Settings UI ----------
function fmt(el, v) {
  if (el.hasAttribute('data-pct')) return Math.round(v * 100) + '%';
  return (+v).toFixed(2).replace(/\.?0+$/, '') + (el.dataset.unit || '');
}
function refreshOutputs() {
  document.querySelectorAll('output[data-for]').forEach((o) => { o.textContent = fmt(o, S[o.dataset.for]); });
}
document.querySelectorAll('[data-key]').forEach((el) => {
  const key = el.dataset.key;
  if (el.type === 'checkbox') el.checked = !!S[key];
  else el.value = S[key];
  el.addEventListener('input', () => {
    S[key] = el.type === 'checkbox' ? el.checked : el.type === 'range' ? parseFloat(el.value) : el.value;
    // the same setting can have a control in two places (e.g. the threshold in Design check): keep them in step
    document.querySelectorAll(`[data-key="${key}"]`).forEach((o) => { if (o !== el) { if (o.type === 'checkbox') o.checked = el.checked; else o.value = el.value; } });
    save();
    refreshOutputs();
    if (OUTPUT_KEYS.includes(key)) sendSettings();
    if (key === 'drawSound') brushSound.volume(S.drawSound);
    if (key === 'stampSound') stampSound.volume(S.stampSound);
    if (key === 'stampAction') { updateSourceFields(); if (rw) drawPaperAndInk(); }
    if (key === 'source') { if (pointCount) doClear(true); updateSourceFields(); start(); afterOutlineChange(); photosModeChanged(); phonesModeChanged(); sheetModeChanged(); }
    if (key === 'camCapture') { if (pointCount) doClear(true); resetBuffers(); sheetModeChanged(); }
    if (key === 'sheetTrigger' || key === 'sheetBoxMode') { sheetModeChanged(); if (rw) drawPaperAndInk(); }
    if (key === 'mapGuides') sendParts();
    if (OUTLINE_KEYS.includes(key)) { buildOutline(); updateSourceFields(); }
    if (key === 'guideOpacity') updatePadGuide();
    if (key === 'outlineOut') sendOutline();
    if (key === 'showQr') sendQr();
    if (key === 'partFit') refitParts();
    if (key === 'paper') { resetBuffers(); if (S.source === 'photos') sendPaperSize(); }
  });
});
refreshOutputs();

function updateSourceFields() {
  const draw = isPad();
  const photos = S.source === 'photos';
  $('fieldDevice').hidden = S.source !== 'camera';
  $('fieldFile').hidden = S.source !== 'image';
  $('fieldCapture').hidden = draw;
  $('sheetFields').hidden = !sheetMode();
  $('btnSubmitSheet').hidden = !sheetMode() || S.sheetTrigger === 'auto';
  $('markFields').hidden = !sheetMode() || S.sheetBoxMode !== 'mark';
  $('stampNote').hidden = !sheetMode() || S.sheetTrigger !== 'stamp';
  $('designFields').hidden = !sheetMode() || S.stampAction !== 'design';
  $('camStage').hidden = draw;
  $('paperRow').hidden = draw;
  $('padStage').hidden = !draw;
  $('padTools').hidden = !draw || photos;
  $('subsPanel').hidden = !photos;
  $('phonesPanel').hidden = S.source !== 'phones';
  $('boxesPanel').hidden = !sheetMode();
  $('inTitle').textContent = sheetMode() ? 'Input: the boxes found' : 'Paper, flattened';
  $('inHint').hidden = !sheetMode();
  $('btnRefind').hidden = !sheetMode();
  $('outTitle').textContent = sheetMode() ? 'Output: ink in your wall boxes' : 'Ink detected';
  $('inkLegend').hidden = sheetMode();
  $('paperPanel').hidden = S.source !== 'camera';
  document.querySelectorAll('[data-for-source]').forEach((el) => { el.hidden = el.dataset.forSource !== S.source; });
  $('mapPanel').hidden = !(S.outlineOn && S.outlineSrc === 'shapes');
  if (wallViewReady) updateWallView();
  if (!$('mapPanel').hidden) requestAnimationFrame(() => drawMap());
  $('camTitle').textContent = photos ? 'Doorway' : draw ? 'Drawing pad' : 'Camera';
  $('camHint').textContent = photos
    ? 'Approved phone drawings appear here and on the output, in the part each visitor chose.'
    : S.source === 'phones'
      ? 'Phone drawings appear here as visitors draw. You can draw here too.'
    : draw
      ? 'Draw with a mouse, trackpad or stylus. Lines appear on the output as you draw.'
      : 'Drag the corner dots to fit the paper outline';
}
updateSourceFields();

// ---------- Sources ----------
async function start() {
  stopCamera();
  running = false;
  try { sheet.state = 'empty'; } catch {} // a new photo or a restart counts as a fresh sheet
  sim = null;
  if (S.source === 'sim') {
    sim = createSim(1280, 720);
    running = true;
  } else if (isPad()) {
    running = true;
  } else if (S.source === 'camera' && !corners) {
    corners = FULL_VIEW.map(([x, y]) => [x, y]); paperMode = 'locked'; // the whole view until you frame the paper
  }
  if (sim || isPad()) { /* started above */ }
  else if (S.source === 'camera' && testMedia) {
    // A test video or photo stands in for the camera (for trying things out without one)
    if (testMedia.kind === 'video') {
      video.srcObject = null;
      if (video.src !== testMedia.url) video.src = testMedia.url;
      video.loop = true; video.muted = true;
      try { await video.play(); } catch (err) { showEmpty("Couldn't play that video: " + err.message); return; }
    }
    running = true;
  } else if (S.source === 'camera') {
    try {
      if (video.src) { video.pause(); video.removeAttribute('src'); video.load(); }
      const id = await pickCamera();
      const want = (deviceId) => navigator.mediaDevices.getUserMedia({
        // Ask for the camera's whole picture: phones film 4:3, and asking for 16:9 crops the top and bottom off
        // (it's scaled down for processing anyway)
        video: { deviceId: deviceId ? { exact: deviceId } : undefined, width: { ideal: 1920 }, height: { ideal: 1440 } },
        audio: false,
      });
      try { stream = await want(id); } catch (e) { if (!id) throw e; stream = await want(''); } // the saved camera is gone: use the default
      // Widest view the camera offers (some start zoomed in)
      try {
        const tr = stream.getVideoTracks()[0], cap = tr.getCapabilities ? tr.getCapabilities() : {};
        if (cap.zoom && cap.zoom.min !== undefined) await tr.applyConstraints({ advanced: [{ zoom: cap.zoom.min }] });
      } catch {}
      video.srcObject = stream;
      await video.play();
      running = true;
      await listCameras();
      // The first start can't see camera names until permission is given; now it can, so switch to the phone if it's there
      const better = await pickCamera();
      const now = stream.getVideoTracks()[0].getSettings().deviceId;
      if (better && now && better !== now && !id) { start(); return; }
    } catch (err) {
      showEmpty('Camera unavailable: ' + err.message);
      return;
    }
  } else if (S.source === 'image') {
    if (!photo) { showEmpty('Pick a photo of a drawing on paper'); return; }
    running = true;
  }
  showEmpty(null);
}

function stopCamera() {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
}

// Cameras. The one you pick is remembered by name (ids can change between visits), and a phone
// camera (iPhone Continuity Camera, or a webcam app like Camo / EpocCam / DroidCam) is picked
// on its own if you haven't chosen one. A phone that connects later shows up without a reload.
const CAM_KEY = 'inkProjector.camera';
const PHONE_CAM = /iphone|ipad|continuity|camo|epoccam|droidcam|iriun|phone|android/i;
let camChosen = null;
let camCount = 0;
try { camChosen = localStorage.getItem(CAM_KEY); } catch {}
const camLabel = (d, i) => d.label || 'Camera ' + (i + 1);

async function videoInputs() {
  try { return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput'); } catch { return []; }
}

// The device id to open: your saved camera if it's here, else a phone camera, else the default.
async function pickCamera() {
  const sel = $('selDevice');
  const devices = await videoInputs();
  if (!devices.some((d) => d.label)) return sel.value; // no permission yet: names arrive after the first start
  const saved = camChosen && devices.find((d) => d.label === camChosen);
  const phone = !camChosen && devices.find((d) => PHONE_CAM.test(d.label));
  const pick = saved || phone;
  return pick ? pick.deviceId : sel.value;
}

async function listCameras() {
  const sel = $('selDevice');
  const devices = await videoInputs();
  const track = stream && stream.getVideoTracks()[0];
  const live = track && track.getSettings ? track.getSettings().deviceId : '';
  sel.innerHTML = '<option value="">Automatic (your phone if connected)</option>' +
    devices.map((d, i) => `<option value="${d.deviceId}">${camLabel(d, i)}${PHONE_CAM.test(d.label) ? ' (phone)' : ''}</option>`).join('');
  sel.value = camChosen && devices.some((d) => d.deviceId === live) ? live : '';
  camCount = devices.length;
  return devices;
}

navigator.mediaDevices && navigator.mediaDevices.addEventListener && navigator.mediaDevices.addEventListener('devicechange', async () => {
  const devices = await videoInputs();
  if (S.source !== 'camera') { camCount = devices.length; return; }
  const before = camCount; camCount = devices.length;
  const id = await pickCamera();
  const track = stream && stream.getVideoTracks()[0];
  const live = track && track.getSettings ? track.getSettings().deviceId : '';
  const gone = track && track.readyState === 'ended';
  if (gone || (id && id !== live && devices.length > before)) start(); // phone connected, or the camera in use went away
  else listCameras();
});

$('selDevice').addEventListener('change', () => {
  const sel = $('selDevice');
  const opt = sel.selectedOptions[0];
  camChosen = sel.value ? opt.textContent.replace(/ \(phone\)$/, '') : null;
  try { camChosen ? localStorage.setItem(CAM_KEY, camChosen) : localStorage.removeItem(CAM_KEY); } catch {}
  if (S.source === 'camera') start();
});
// ---------- Test video or photo in place of the camera ----------
let testMedia = null; // { kind: 'video' | 'image', url, img?, name }
$('btnTestVideo').addEventListener('click', () => $('testFile').click());
$('testFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  if (testMedia) URL.revokeObjectURL(testMedia.url);
  const url = URL.createObjectURL(file);
  if (file.type.startsWith('image/')) {
    const img = new Image();
    img.src = url;
    try { await img.decode(); } catch { showEmpty("Couldn't open that photo."); return; }
    testMedia = { kind: 'image', url, img, name: file.name };
  } else testMedia = { kind: 'video', url, name: file.name };
  updateTestUi();
  start();
});
$('btnTestPause').addEventListener('click', () => {
  if (!testMedia || testMedia.kind !== 'video') return;
  if (video.paused) video.play(); else video.pause();
  updateTestUi();
});
$('btnTestStop').addEventListener('click', () => {
  if (testMedia) URL.revokeObjectURL(testMedia.url);
  testMedia = null;
  video.pause(); video.removeAttribute('src'); video.load();
  updateTestUi();
  start();
});
function updateTestUi() {
  $('testCtl').hidden = !testMedia;
  $('btnTestVideo').textContent = testMedia ? 'Pick another video or photo…' : 'Test with a video or photo…';
  if (!testMedia) return;
  $('testName').textContent = `Using ${testMedia.kind === 'video' ? 'the video' : 'the photo'} "${testMedia.name}" instead of the camera${testMedia.kind === 'video' ? ', on a loop' : ''}.`;
  $('btnTestPause').hidden = testMedia.kind !== 'video';
  $('btnTestPause').textContent = video.paused ? 'Play' : 'Pause';
}

$('fileInput').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const img = new Image();
  img.onload = () => {
    photo = img;
    if (S.paperFrame) { corners = S.paperFrame.map(([x, y]) => [x, y]); paperMode = 'locked'; autoLocked = false; }
    else { corners = null; paperMode = 'auto'; }
    start();
  };
  img.src = URL.createObjectURL(file);
});
$('btnStart').addEventListener('click', () => { start(); if (sheetMode()) refindBoxes(true); });

// Find the boxes (sticky notes, drawn boxes) again, from scratch: your dragged outlines are replaced.
// With "soon", it waits for the camera to give a fresh picture first.
function refindBoxes(soon) {
  S.sheetBoxesByHand = false;
  S.designChosen = false; // the first box stamped picks the design box again
  S.sheetBoxes = null;
  save();
  stamp.state = 'idle'; stamp.badge = null;
  // Done on the next few camera frames (after a restart the first frames can be dark)
  stamp.refind = { until: performance.now() + (soon ? 4000 : 1500), best: -1 };
  setSheetStatus(soon ? 'Restarting the camera and finding the boxes again…' : 'Finding the boxes again…');
}
// Called from stampTick while a re-find is running: keep the best result over a few frames
function refindTick(now) {
  const rf = stamp.refind;
  const r = placeBoxesForMe();
  const got = r ? r.notes + r.drawn : 0;
  if (r && got > rf.best) { rf.best = got; rf.total = r.total; rf.boxes = S.sheetBoxes; }
  else if (rf.boxes) { S.sheetBoxes = rf.boxes; save(); } // a worse frame doesn't undo a better one
  if ((r && got === r.total) || now > rf.until) {
    stamp.refind = null;
    const total = rf.total || sheetLayout().boxes.length;
    setSheetStatus(rf.best === total ? `Found all ${total} boxes.` : `Found ${Math.max(0, rf.best)} of ${total} boxes. Keep hands off the sheet and press Find boxes again, or drag the missing outlines onto their boxes.`);
    sheet.justSent = now; // keep that message up for a moment
  }
  if (rw) drawPaperAndInk();
}
$('btnRefind').addEventListener('click', () => refindBoxes(false));

function showEmpty(msg) {
  const el = $('camEmpty');
  el.hidden = !msg;
  if (msg) el.textContent = msg;
}

function grabFrame(now) {
  let sw, sh, src;
  if (sim) {
    // Render the simulation on a GPU canvas, then copy it like a camera frame (much faster)
    sw = sim.width; sh = sim.height; src = simCanvas;
    if (simCanvas.width !== sw) { simCanvas.width = sw; simCanvas.height = sh; }
    sim.draw(simCtx, now);
  }
  else if (S.source === 'camera' && testMedia && testMedia.kind === 'image') {
    sw = testMedia.img.naturalWidth; sh = testMedia.img.naturalHeight; src = testMedia.img;
  }
  else if (S.source === 'camera') {
    if (video.readyState < 2 || !video.videoWidth) return false;
    sw = video.videoWidth; sh = video.videoHeight; src = video;
  } else if (photo) { sw = photo.naturalWidth; sh = photo.naturalHeight; src = photo; }
  else return false;

  const scale = Math.min(1, (sheetMode() ? 960 : 1280) / sw); // sheets: plenty for the stamp and pencil, and lighter
  const w = Math.round(sw * scale), h = Math.round(sh * scale);
  if (frame.width !== w || frame.height !== h) {
    frame.width = w; frame.height = h;
    cam.width = w; cam.height = h;
    small.width = 240; small.height = Math.round(240 * h / w);
  }
  fctx.save();
  if (S.mirror) { fctx.translate(w, 0); fctx.scale(-1, 1); }
  fctx.drawImage(src, 0, 0, w, h);
  fctx.restore();
  frameData = fctx.getImageData(0, 0, w, h);
  return true;
}

// ---------- Paper detection ----------
function cornerDist(a, b) {
  let m = 0;
  for (let k = 0; k < 4; k++) m = Math.max(m, Math.hypot(a[k][0] - b[k][0], a[k][1] - b[k][1]));
  return m;
}

// While searching, the outline follows the paper. Once it has held still for a moment it
// locks itself, so a hand covering a corner can't drag the outline (and the captured ink) around.
// Clear unlocks it again so the next sheet is found.
function runDetect(now) {
  sctx.drawImage(frame, 0, 0, small.width, small.height);
  const res = detectPaper(sctx.getImageData(0, 0, small.width, small.height));
  if (!res) { paperSeen = false; stableSince = 0; return; }
  paperSeen = true;
  if (!corners) { corners = res.corners; stableSince = now; return; }
  const diff = cornerDist(res.corners, corners);
  if (diff < 0.012) {
    corners = corners.map((c, k) => [c[0] + (res.corners[k][0] - c[0]) * 0.3, c[1] + (res.corners[k][1] - c[1]) * 0.3]);
    candidate = null;
    if (!stableSince) stableSince = now;
    if (now - stableSince > 600 && !awaiting) { paperMode = 'locked'; autoLocked = true; }
  } else {
    stableSince = 0;
    if (candidate && cornerDist(candidate.c, res.corners) < 0.012) {
      // A big change that holds steady: the paper really moved.
      if (now - candidate.since > 700) { corners = res.corners; candidate = null; }
    } else {
      candidate = { c: res.corners, since: now };
    }
  }
}

function quadPx() {
  const r = ((S.rotation % 4) + 4) % 4;
  const q = [];
  for (let k = 0; k < 4; k++) {
    const [x, y] = corners[(k + r) % 4];
    q.push([x * frame.width, y * frame.height]);
  }
  return q;
}

function rectSizeFor(q) {
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const across = (d(q[0], q[1]) + d(q[3], q[2])) / 2;
  const down = (d(q[0], q[3]) + d(q[1], q[2])) / 2;
  // The whole camera view keeps the camera's own shape, so notes look as they really are
  const ratio = isFullView() && frame.width ? frame.width / frame.height : PAPER_RATIO[S.paper] || 1.4142;
  const L = sheetMode() ? PHOTO_LONG_SIDE : LONG_SIDE; // a whole sheet of small boxes needs more detail
  if (isFullView()) return ratio >= 1 ? [L, Math.round(L / ratio)] : [Math.round(L * ratio), L];
  if (ratio === 1) return [Math.round(L * 0.83), Math.round(L * 0.83)];
  return across >= down ? [L, Math.round(L / ratio)] : [Math.round(L / ratio), L];
}

function resetBuffers() { rw = rh = 0; }

function ensureBuffers(w, h) {
  if (w === rw && h === rh) return;
  if (pointCount) doClear(true); // the paper's shape changed, so old points no longer line up
  rw = w; rh = h;
  rect = new ImageData(w, h);
  inkView = new ImageData(w, h);
  inkBuf = makeInkBuffers(w, h);
  hold = new Uint8Array(w * h);
  committed = new Uint8Array(w * h);
  paperCv.width = w; paperCv.height = h;
  if (!sheetMode()) { inkCv.width = w; inkCv.height = h; } // with sheets, it shows the wall boxes instead (drawBoxesOutput)
  if (building) sendOutline(); // its placement depends on the drawing area's shape
}

// ---------- Capturing ink ----------
function keep(i) {
  return ((Math.imul(i + 1, 2654435761) >>> 0) / 4294967296) < S.density;
}

function updateCommit(inkCount, now) {
  const mask = inkBuf.mask;
  if (awaiting) {
    if (inkCount < Math.max(40, awaiting.baseline * 0.15)) {
      if (!awaiting.lowSince) awaiting.lowSince = now;
      else if (now - awaiting.lowSince > 500) endAwaiting();
    } else awaiting.lowSince = 0;
    if (awaiting) { hold.fill(0); return; }
  }
  const holdFrames = Math.max(2, Math.min(250, Math.round(S.hold * fps)));
  const d = rect.data;
  const pts = [];
  const n = rw * rh;
  const still = S.waitStill ? stillnessMap() : null;
  for (let i = 0; i < n; i++) {
    if (committed[i]) continue;
    if (still && !still[motionBlockOf(i)]) continue; // something is moving nearby (hand, pen): wait
    if (mask[i]) {
      if (++hold[i] >= holdFrames) {
        committed[i] = 1;
        if (keep(i) && pointCount + pts.length / 5 < MAX_POINTS) {
          const j = i * 4;
          pts.push((i % rw + 0.5) / rw, ((i / rw | 0) + 0.5) / rh, d[j], d[j + 1], d[j + 2]);
        }
      }
    } else if (hold[i]) {
      hold[i] = hold[i] > 2 ? hold[i] - 2 : 0;
    }
  }
  if (pts.length) {
    const arr = new Float32Array(pts);
    chunks.push(arr);
    pointCount += arr.length / 5;
    CH.postMessage({ type: 'add', aspect: rw / rh, res: Math.max(rw, rh), pts: arr });
  }
}

// Motion detection on a coarse grid. A block counts as "still" when neither it nor any
// block within two blocks of it changed since the last frame. This keeps the pen body
// and hand from being captured while they move across the page.
const MB = 24;
let prevGray = null, mbw = 0, mbh = 0, moving = null, stillArr = null;
function motionBlockOf(i) {
  return ((i / rw | 0) / MB | 0) * mbw + ((i % rw) / MB | 0);
}
function stillnessMap() {
  const g = inkBuf.gray;
  const n = rw * rh;
  mbw = Math.ceil(rw / MB); mbh = Math.ceil(rh / MB);
  if (!prevGray || prevGray.length !== n) {
    prevGray = new Float32Array(g);
    moving = new Uint16Array(mbw * mbh);
    stillArr = new Uint8Array(mbw * mbh);
  }
  moving.fill(0);
  for (let i = 0; i < n; i++) {
    const dlt = g[i] - prevGray[i];
    if (dlt > 28 || dlt < -28) moving[motionBlockOf(i)]++;
  }
  prevGray.set(g);
  for (let by = 0; by < mbh; by++) {
    for (let bx = 0; bx < mbw; bx++) {
      let ok = 1;
      for (let oy = -2; oy <= 2 && ok; oy++) {
        const yy = by + oy;
        if (yy < 0 || yy >= mbh) continue;
        for (let ox = -2; ox <= 2; ox++) {
          const xx = bx + ox;
          if (xx < 0 || xx >= mbw) continue;
          if (moving[yy * mbw + xx] > 4) { ok = 0; break; }
        }
      }
      stillArr[by * mbw + bx] = ok;
    }
  }
  return stillArr;
}

function endAwaiting() {
  awaiting = null;
  $('awaitBanner').hidden = true;
}

function doClear(local) {
  const now = performance.now();
  if (now - lastClear < 400) return;
  if (S.source === 'photos' && local !== true) api('clear', {}).catch(() => {}); // forget approved drawings too
  try { phoneStrokes.clear(); visitorChunks.clear(); if (owner) owner.fill(0); } catch {} // phone strokes waiting to be replayed, and who drew what (not set up yet at start)
  lastClear = now;
  if (committed) committed.fill(0);
  if (hold) hold.fill(0);
  chunks = [];
  pointCount = 0;
  CH.postMessage({ type: 'clear' });
  if (sim) sim.reset();
  clearPad();
  placed.clear();
  seenApproved.clear();
  clearedAt = now;
  partChunks.clear();
  try { sheetCleared(); } catch {} // (not set up yet at start)
  let keepPaper = false;
  try { keepPaper = sheetMode() && sheetByButton(); } catch {} // whole sheets read with Submit keep the paper outline
  if (autoLocked && !keepPaper) { paperMode = 'auto'; autoLocked = false; stableSince = 0; candidate = null; }
  // The old drawing is probably still under the camera. Don't capture it again
  // until it disappears (sheet removed or swapped).
  if (!sim && !isPad() && !sheetMode() && lastInkCount > 80) {
    awaiting = { baseline: lastInkCount, lowSince: 0 };
    $('awaitBanner').hidden = false;
  }
  const b = $('btnClear');
  b.classList.add('flash');
  setTimeout(() => b.classList.remove('flash'), 180);
}

$('btnClear').addEventListener('click', () => doClear());
$('btnRecapture').addEventListener('click', endAwaiting);

// ---------- Drawing the operator views ----------
function drawCamera() {
  camCtx.putImageData(frameData, 0, 0);
  if (!corners) return;
  const q = corners.map(([x, y]) => [x * cam.width, y * cam.height]);
  const color = paperMode === 'locked' ? '#7cc4ff' : paperSeen ? '#5fd38d' : '#ffb547';
  const u = cam.width / 640;
  camCtx.lineWidth = 2.5 * u;
  camCtx.strokeStyle = color;
  camCtx.beginPath();
  q.forEach(([x, y], k) => (k ? camCtx.lineTo(x, y) : camCtx.moveTo(x, y)));
  camCtx.closePath();
  camCtx.stroke();
  q.forEach(([x, y]) => {
    camCtx.beginPath();
    camCtx.arc(x, y, 7 * u, 0, Math.PI * 2);
    camCtx.fillStyle = color;
    camCtx.fill();
    camCtx.lineWidth = 2 * u;
    camCtx.strokeStyle = '#000';
    camCtx.stroke();
  });
  // Mark which edge becomes the top of the output
  const r = ((S.rotation % 4) + 4) % 4;
  const a = q[r], b = q[(r + 1) % 4];
  camCtx.font = `600 ${13 * u}px -apple-system, sans-serif`;
  camCtx.textAlign = 'center';
  camCtx.fillStyle = color;
  camCtx.fillText('TOP', (a[0] + b[0]) / 2, (a[1] + b[1]) / 2 - 10 * u);
  // The stamp, when it's seen
  if (stampMode() && stamp.seen) {
    camCtx.beginPath();
    camCtx.arc(stamp.seen.x, stamp.seen.y, Math.max(14 * u, stamp.seen.r * 1.6), 0, Math.PI * 2);
    camCtx.lineWidth = 2 * u;
    camCtx.strokeStyle = '#ffffff';
    camCtx.stroke();
  }
  drawStampOnCamera(u);
}

function drawPaperAndInk() {
  paperCtx.putImageData(rect, 0, 0);
  if (sheetMode()) {
    // Input: the camera's picture with the boxes found on it. Output: each box's ink, straightened and
    // laid into its wall box, as it will go to the wall.
    drawMarkedBoxes();
    drawStampOnPaper();
    drawBoxesOutput();
    return;
  }
  const v = inkView.data, mask = inkBuf.mask, d = rect.data;
  const n = rw * rh;
  const muted = !!awaiting;
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    if (committed[i]) { v[j] = 244; v[j + 1] = 241; v[j + 2] = 234; }
    else if (mask[i]) {
      if (muted) { v[j] = 90; v[j + 1] = 90; v[j + 2] = 96; }
      else { v[j] = 255; v[j + 1] = 154; v[j + 2] = 46; }
    } else { v[j] = 14; v[j + 1] = 15; v[j + 2] = 18; }
    v[j + 3] = 255;
  }
  inkCtx.putImageData(inkView, 0, 0);
  if (sheetMode() && S.sheetBoxMode === 'mark') drawMarkedBoxes();
  else if (sheetMode() && lastDrawnBoxes) {
    // The boxes found on the sheet, named after the wall box each one goes to
    for (const c of [paperCtx, inkCtx]) {
      c.lineWidth = 3;
      c.strokeStyle = '#5fd38d';
      c.fillStyle = '#5fd38d';
      c.font = '600 14px -apple-system, sans-serif';
      for (const b of lastDrawnBoxes) {
        c.beginPath();
        b.quad.forEach(([x, y], k) => (k ? c.lineTo(x, y) : c.moveTo(x, y)));
        c.closePath();
        c.stroke();
        c.fillText(b.name || '', b.quad[0][0] + 6, b.quad[0][1] + 18);
      }
    }
  }
  drawStampOnPaper();
}

function updateStatus() {
  const pp = $('pillPaper');
  if (S.source === 'photos') { pp.textContent = 'Taking phone drawings'; pp.className = 'pill ok'; }
  else if (S.source === 'draw') { pp.textContent = 'Drawing on screen'; pp.className = 'pill ok'; }
  else if (S.source === 'phones') { pp.textContent = 'Phones drawing live'; pp.className = 'pill ok'; }
  else if (!corners) { pp.textContent = 'Paper: searching…'; pp.className = 'pill warn'; }
  else if (paperMode === 'locked' && isFullView()) { pp.textContent = 'Reading the whole camera view'; pp.className = 'pill ok'; }
  else if (paperMode === 'locked') { pp.textContent = autoLocked ? 'Paper: found & locked' : 'Paper: your frame (locked)'; pp.className = 'pill ok'; }
  else { pp.textContent = paperSeen ? 'Paper: found (auto)' : 'Paper: not visible'; pp.className = paperSeen ? 'pill ok' : 'pill warn'; }

  const now = performance.now();
  let proj = 0;
  for (const [id, o] of outputs) {
    if (now - o.last > 5000) outputs.delete(id);
    else if (!o.preview) proj++;
  }
  const po = $('pillOutput');
  po.textContent = proj ? `Output: ${proj} window${proj > 1 ? 's' : ''} open` : 'Output: none open';
  po.className = proj ? 'pill ok' : 'pill';
  $('pillStats').textContent = `${Math.round(fps)} fps · ${pointCount.toLocaleString()} particles`;
  $('btnAuto').classList.toggle('active', paperMode === 'auto');
  $('btnLock').classList.toggle('active', paperMode === 'locked');
}

// ---------- Main loop ----------
function tick(now) {
  requestAnimationFrame(tick);
  // Whole-sheet capture doesn't need every frame: about 12 a second is plenty and much lighter
  if (!running || now - lastProc < (sheetMode() && !isPad() ? 1000 / 12 : 1000 / 30) - 2) return;
  lastProc = now;
  if (isPad()) {
    padTick();
    if (++frameNo % 10 === 0) updateStatus();
    return;
  }
  if (!grabFrame(now)) return;
  frameNo++;

  fpsFrames++;
  if (now - fpsT > 1000) { fps = (fpsFrames * 1000) / (now - fpsT); fpsFrames = 0; fpsT = now; }

  const sheet = sheetMode();
  if (paperMode === 'auto' && frameNo % (sheet ? 2 : 3) === 0) runDetect(now);
  drawCamera();
  if (corners) {
    // With a captured sheet still lying there, only check now and then whether it's been taken away
    const idle = sheet && sheetWaitingForRemoval() && frameNo % 4 !== 0;
    if (!idle) {
      const q = quadPx();
      const [w, h] = rectSizeFor(q);
      ensureBuffers(w, h);
      warpQuad(frameData, q, rect);
      // Whole sheets are only read with no hand over them, so the skin check isn't needed there (and it
      // can mistake grey lines on warm-tinted paper for skin)
      lastInkCount = extractInk(rect, sheet ? { ...S, ignoreSkin: false } : S, inkBuf);
      // With sheets, the pencil pass and the two views are the heavy part: do them a few times a second,
      // and not at all while the stamp is in use (they're redone fresh for the square being sent)
      const busy = sheet && stampMode() && stamp.state !== 'idle';
      const full = !sheet || (!busy && frameNo % 4 === 0);
      if (sheet && full && S.faintLines > 0) lastInkCount = addFaintLines(rect, S, inkBuf, 0.2 - 0.14 * S.faintLines); // pencil, fine pen
      if (sheet) sheetTick(now, lastInkCount); else updateCommit(lastInkCount, now);
      if (full || (busy && frameNo % 3 === 0)) drawPaperAndInk(); // keep the stamp badge moving
      if (sheet && full && designMode()) drawDesignCheck(); // the design box as the stamp would read it
    }
  } else if (sheet) sheetTick(now, 0);
  if (frameNo % 10 === 0) updateStatus();
}
requestAnimationFrame(tick);

// ---------- Paper buttons and corner dragging ----------
// A frame you set yourself (dragged corners, Lock, Full frame) is kept, and saved so it's still there
// after a reload: every sheet is read inside it. Auto-detect forgets it.
function keepFrame() {
  if (!corners) return;
  S.paperFrame = corners.map(([x, y]) => [x, y]);
  if (!S.sheetBoxesByHand) S.sheetBoxes = null; // the boxes are placed relative to the frame: find them again
  save();
}
$('btnAuto').addEventListener('click', () => {
  paperMode = 'auto'; autoLocked = false; stableSince = 0; candidate = null;
  delete S.paperFrame;
  if (!S.sheetBoxesByHand) S.sheetBoxes = null;
  save();
  updateStatus();
});
$('btnLock').addEventListener('click', () => { if (corners) { paperMode = 'locked'; autoLocked = false; keepFrame(); } updateStatus(); });
$('btnFull').addEventListener('click', () => {
  corners = FULL_VIEW.map(([x, y]) => [x, y]);
  paperMode = 'locked';
  autoLocked = false;
  keepFrame();
  updateStatus();
});
$('btnRotate').addEventListener('click', () => {
  S.rotation = (S.rotation + 1) % 4;
  save();
  if (pointCount) doClear(true);
  resetBuffers();
});

let dragging = -1;
function camPoint(e) {
  const r = cam.getBoundingClientRect();
  return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height, r];
}
cam.addEventListener('pointerdown', (e) => {
  if (teachingSticker) { teachSticker(e); return; }
  if (!corners) return;
  const [x, y, r] = camPoint(e);
  let best = -1, bestD = 22;
  corners.forEach(([cx, cy], k) => {
    const d = Math.hypot((cx - x) * r.width, (cy - y) * r.height);
    if (d < bestD) { bestD = d; best = k; }
  });
  if (best >= 0) {
    dragging = best;
    paperMode = 'locked';
    autoLocked = false;
    cam.setPointerCapture(e.pointerId);
  }
});
cam.addEventListener('pointermove', (e) => {
  if (dragging < 0) return;
  const [x, y] = camPoint(e);
  corners[dragging] = [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))];
});
cam.addEventListener('pointerup', () => { if (dragging >= 0) keepFrame(); dragging = -1; updateStatus(); });

// ---------- Teaching the stamp's sticker ----------
// Press Teach, then click the sticker on top of the stamp in the Camera view: its colour is saved, and the
// camera looks for a star-shaped spot of that colour from then on.
let teachingSticker = false;
$('btnTeachStar').addEventListener('click', () => {
  teachingSticker = !teachingSticker;
  $('btnTeachStar').classList.toggle('active', teachingSticker);
  $('btnTeachStar').textContent = teachingSticker ? 'Now click the sticker in the Camera view (or press again to cancel)' : 'Teach a new sticker';
  if (teachingSticker) setSheetStatus('Hold the stamp under the camera and click the sticker on top of it in the Camera view.');
});
$('btnPinkStar').addEventListener('click', () => {
  delete S.stampColor; delete S.stampContrast; delete S.stampWhite; delete S.stampShape; save(); updateStickerUi();
  setSheetStatus('Back to the red dot.');
});
function teachSticker(e) {
  teachingSticker = false;
  $('btnTeachStar').classList.remove('active');
  $('btnTeachStar').textContent = 'Teach a new sticker';
  if (!frameData) return;
  const [fx, fy] = camPoint(e);
  const got = learnSticker(frameData, Math.round(fx * frameData.width), Math.round(fy * frameData.height));
  if (!got) {
    setSheetStatus("Couldn't tell the sticker apart from the handle there. Click right on the middle of the sticker and try again.");
    return;
  }
  const col = got.col;
  S.stampColor = col; S.stampContrast = got.contrast; S.stampWhite = got.white;
  // Its shape: whichever of a dot or a star is found there
  S.stampShape = 'dot';
  let found = findStampStar(frameData);
  if (!found) { S.stampShape = 'star'; found = findStampStar(frameData); }
  if (!found) S.stampShape = 'dot';
  save(); updateStickerUi();
  setSheetStatus(found ? `Got it: the ${S.stampShape} is found. Hold the stamp on a box to try it.`
    : "Saved the sticker's colour, but it isn't found as a dot or a star yet. Make sure the whole sticker shows, flat on top, then hold the stamp on a box.");
}
// The sticker's colour from a click: compare the middle of the click with the ring around it (the
// handle), and take the pixels that stand out from the handle most. Works for pale stickers too.
function learnSticker(fd, px, py) {
  const W = fd.width, H = fd.height, d = fd.data;
  const at = (x, y) => { const j = (Math.min(H - 1, Math.max(0, y)) * W + Math.min(W - 1, Math.max(0, x))) * 4; return [d[j], d[j + 1], d[j + 2]]; };
  const chroma = ([r, g, b]) => { const s2 = r + g + b + 1; return [r / s2, g / s2]; };
  const med = (arr, i) => arr.map((c) => c[i]).sort((a, b) => a - b)[arr.length >> 1];
  // The handle: rings at a few distances from the click (the sticker can look small or big, depending on
  // how far the camera is); the brightest one is the white handle, not the sticker or the dark base
  let bg = null, R = 10;
  for (const r of [6, 9, 13, 18, 25, 34]) {
    const ring = [];
    for (let k = 0; k < 32; k++) ring.push(at(px + Math.round(Math.cos(k * 0.196) * r), py + Math.round(Math.sin(k * 0.196) * r)));
    const c = [med(ring, 0), med(ring, 1), med(ring, 2)];
    if (!bg || Math.max(...c) > Math.max(...bg) + 4) { bg = c; R = r; }
  }
  const bgc = chroma(bg);
  const inner = [];
  const r0 = Math.max(4, Math.round(R * 0.4));
  for (let y = py - r0; y <= py + r0; y++) for (let x = px - r0; x <= px + r0; x++) {
    const c = at(x, y), cc = chroma(c);
    inner.push({ c, dist: Math.hypot(cc[0] - bgc[0], cc[1] - bgc[1]) });
  }
  inner.sort((a, b) => b.dist - a.dist);
  const top = inner.slice(0, Math.max(3, inner.length >> 2)).map((t) => t.c);
  const col = [med(top, 0), med(top, 1), med(top, 2)], cc = chroma(col);
  const contrast = Math.hypot(cc[0] - bgc[0], cc[1] - bgc[1]);
  if (contrast < 0.018) return null;
  return { col, contrast, bg, white: frameWhite(fd) };
}

function updateStickerUi() {
  const c = S.stampColor, taught = Array.isArray(c);
  $('stickerSwatch').style.background = taught ? `rgb(${c.join(',')})` : `rgb(${RED_DOT.color.join(',')})`;
  $('stickerSwatch').classList.toggle('dot', markerShape() === 'dot');
  $('stickerName').textContent = taught ? `Your ${markerShape()}` : 'Red dot';
  $('btnPinkStar').hidden = !taught;
}
updateStickerUi();

// ---------- Drawing on screen ----------
// Strokes are drawn twice: on the visible pad (2x, crisp) and on a hidden canvas at the
// capture resolution. New pixels on the hidden canvas become particles right away;
// no hold time or motion check is needed because there's no hand or pen in the picture.
const PAD_SCALE = 2;
const PAD_COLORS = ['#17171d', '#e03131', '#e8590c', '#f2c200', '#2b8a3e', '#15aabf', '#1c4fd8', '#7048e8', '#c2255c', '#f06595'];
const pad = $('pad');
const padCtx = pad.getContext('2d');
const padRaster = document.createElement('canvas');
const padRctx = padRaster.getContext('2d', { willReadFrequently: true });
let padDirty = false, padDrawing = false;
let padVersion = 0; // goes up whenever the pad's picture changes (the wall view redraws only then)

function padTick() {
  const a = areaAspect();
  const L = padLong();
  const w = a >= 1 ? L : Math.round(L * a), h = a >= 1 ? Math.round(L / a) : L;
  ensureBuffers(w, h);
  if (padRaster.width !== w || padRaster.height !== h) {
    padRaster.width = w; padRaster.height = h;
    pad.width = w * PAD_SCALE; pad.height = h * PAD_SCALE;
  }
  if (pendingReplay) replayApproved();
  if (deferredParts.length && building) deferredParts.splice(0).forEach(placePart);
  if (!padDirty) return;
  padDirty = false;
  const d = padRctx.getImageData(0, 0, w, h).data;
  const pts = [];
  for (let i = 0, j = 3; i < w * h; i++, j += 4) {
    if (committed[i] || d[j] < 60) continue; // low enough to keep tiny stipple dots
    committed[i] = 1;
    if (pointCount + pts.length / 5 < MAX_POINTS) { // keep every pixel so brush texture survives
      pts.push((i % w + 0.5) / w, ((i / w | 0) + 0.5) / h, d[j - 3], d[j - 2], d[j - 1]);
    }
  }
  if (pts.length) {
    const arr = new Float32Array(pts);
    chunks.push(arr);
    pointCount += arr.length / 5;
    CH.postMessage({ type: 'add', aspect: w / h, res: Math.max(w, h), pts: arr, live: drawsLive() });
  }
}

function clearPad() {
  padVersion++;
  padCtx.clearRect(0, 0, pad.width, pad.height);
  padRctx.clearRect(0, 0, padRaster.width, padRaster.height);
}

function padPos(e) {
  if (wallPen) return wallPos(e); // drawing on the wall view: through the corners of the shape it started in
  const r = pad.getBoundingClientRect();
  return [((e.clientX - r.left) / r.width) * padRaster.width, ((e.clientY - r.top) / r.height) * padRaster.height];
}

function paintMarks(c, s, marks) {
  c.lineCap = 'round';
  for (const m of marks) {
    if (m.t === 'd') {
      c.fillStyle = m.c;
      c.beginPath();
      c.arc(m.x * s, m.y * s, m.r * s, 0, Math.PI * 2);
      c.fill();
    } else if (m.t === 'p') {
      c.fillStyle = m.c;
      c.beginPath();
      m.pts.forEach(([px, py], k) => (k ? c.lineTo(px * s, py * s) : c.moveTo(px * s, py * s)));
      c.closePath();
      c.fill();
    } else {
      c.strokeStyle = m.c;
      c.lineWidth = m.w * s;
      c.beginPath();
      c.moveTo(m.x1 * s, m.y1 * s);
      c.lineTo(m.x2 * s, m.y2 * s);
      c.stroke();
    }
  }
}

function marksBounds(marks) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const add = (x, y, r) => {
    if (x - r < x0) x0 = x - r; if (y - r < y0) y0 = y - r;
    if (x + r > x1) x1 = x + r; if (y + r > y1) y1 = y + r;
  };
  for (const m of marks) {
    if (m.t === 'd') add(m.x, m.y, m.r + 2);
    else if (m.t === 'p') m.pts.forEach(([x, y]) => add(x, y, 2));
    else { add(m.x1, m.y1, m.w / 2 + 2); add(m.x2, m.y2, m.w / 2 + 2); }
  }
  return { x0, y0, x1, y1 };
}

// When drawing is limited to a shape, new marks are painted on a scratch canvas, cut to the
// allowed area (strokeClip), and only then added to the pad. Only the marks' bounding box is touched.
const scratchR = document.createElement('canvas');
const scratchD = document.createElement('canvas');
let strokeClip = null;

function drawMarks(marks) {
  if (!marks.length) return;
  padVersion++;
  if (!strokeClip) {
    paintMarks(padRctx, 1, marks);
    paintMarks(padCtx, PAD_SCALE, marks);
    padDirty = true;
    return;
  }
  paintClipped(marksBounds(marks), strokeClip, (g, s) => paintMarks(g, s, marks));
}

// Paints into both pad canvases through a clip mask (a canvas whose alpha is the allowed area,
// stretched over the whole pad). bb is the area touched, in capture pixels.
function paintClipped(bb, clip, paint) {
  for (const [c, s, scratch] of [[padRctx, 1, scratchR], [padCtx, PAD_SCALE, scratchD]]) {
    const W = c.canvas.width, H = c.canvas.height;
    if (scratch.width !== W || scratch.height !== H) { scratch.width = W; scratch.height = H; }
    const sx = Math.max(0, Math.floor(bb.x0 * s)), sy = Math.max(0, Math.floor(bb.y0 * s));
    const ex = Math.min(W, Math.ceil(bb.x1 * s)), ey = Math.min(H, Math.ceil(bb.y1 * s));
    if (ex <= sx || ey <= sy) continue;
    const g = scratch.getContext('2d');
    g.globalCompositeOperation = 'source-over';
    g.clearRect(sx, sy, ex - sx, ey - sy);
    paint(g, s);
    g.globalCompositeOperation = 'destination-in';
    const kx = clip.width / W, ky = clip.height / H;
    g.drawImage(clip, sx * kx, sy * ky, (ex - sx) * kx, (ey - sy) * ky, sx, sy, ex - sx, ey - sy);
    g.globalCompositeOperation = 'source-over';
    c.drawImage(scratch, sx, sy, ex - sx, ey - sy, sx, sy, ex - sx, ey - sy);
  }
  padDirty = true;
}

const pressureOf = (e) => (e.pointerType === 'pen' && e.pressure > 0 ? e.pressure : 0);
let padStrokeObj = null;

// Drawing sound on this laptop when drawing on the pad (the output window plays its own when
// drawing straight on the projection).
const brushSound = createBrushSound();
// Printmaking sounds for the stamp: a pencil drawing while it's held, the print peeling when it leaves the
// page, and a bit of magic when the drawing shows up on the wall.
// Browsers only play sound once the page has been clicked or a key pressed, so the first one unlocks it.
const stampSound = createStampSound();
stampSound.volume(S.stampSound);
$('btnTrySound').addEventListener('click', () => { stampSound.unlock(); stampSound.preview(); });
for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, () => stampSound.unlock(), { capture: true });
brushSound.volume(S.drawSound);
const padArea = () => { const r = (wallOn() ? wallView : pad).getBoundingClientRect(); return { left: r.left, width: r.width }; };

function padDown(e) {
  if (S.source === 'photos') return; // visitors choose the part on their phone
  if (wallOn()) {
    wallPen = wallPartAt(e);
    if (!wallPen) return; // started outside every shape: draws nothing
  }
  brushSound.begin(e.clientX, e.clientY, { brush: S.padBrush, size: S.padSize, area: padArea(), time: e.timeStamp });
  padDrawing = true;
  e.currentTarget.setPointerCapture(e.pointerId);
  strokeClip = clipForStroke(padPos(e));
  padStrokeObj = createStroke({ brush: S.padBrush, size: S.padSize, color: S.padColor, mix: S.padMix });
  drawMarks(padStrokeObj.begin(padPos(e), pressureOf(e)));
}
function padMove(e) {
  if (!padDrawing) return;
  const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
  for (const ev of evs.length ? evs : [e]) {
    drawMarks(padStrokeObj.move(padPos(ev), pressureOf(ev)));
    brushSound.move(ev.clientX, ev.clientY, pressureOf(ev), ev.timeStamp);
  }
}
const padUp = () => { padDrawing = false; wallPen = null; brushSound.end(); };
pad.addEventListener('pointerdown', padDown);
pad.addEventListener('pointermove', padMove);
['pointerup', 'pointercancel'].forEach((t) => pad.addEventListener(t, padUp));

// Strokes drawn straight onto the projection (output window), in drawing-area fractions.
// They go through the same brushes and shape limits as the pad. The output window is usually the
// focused one then, and this page may be throttled, so the pad is flushed right away.
let remoteStroke = null, flushTimer = 0;
function drawRemote(m) {
  if (!drawsLive() || !padRaster.width) return;
  const p = [m.u * padRaster.width, m.v * padRaster.height];
  if (m.phase === 'down') {
    strokeClip = clipForStroke(p);
    remoteStroke = createStroke({ brush: S.padBrush, size: S.padSize, color: S.padColor, mix: S.padMix });
    drawMarks(remoteStroke.begin(p, m.pressure || 0));
  } else if (m.phase === 'move' && remoteStroke) {
    drawMarks(remoteStroke.move(p, m.pressure || 0));
  } else if (m.phase === 'up') {
    remoteStroke = null;
  }
  // Flush now rather than on a timer: when this page isn't the focused window, Chrome slows its
  // timers and animation frames down to about once a second, which made drawing lag badly.
  const now = performance.now();
  if (m.phase === 'up' || now - lastFlush > 25) { lastFlush = now; padTick(); }
  else if (!flushTimer) flushTimer = setTimeout(() => { flushTimer = 0; lastFlush = performance.now(); padTick(); }, 30);
}
let lastFlush = 0;

function renderBrushes() {
  $('brushes').innerHTML = BRUSHES.map((b) =>
    `<button class="brush${b.id === S.padBrush ? ' on' : ''}" data-brush="${b.id}">${b.label}</button>`).join('');
}
$('brushes').addEventListener('click', (e) => {
  const id = e.target.dataset && e.target.dataset.brush;
  if (!id) return;
  S.padBrush = id;
  save();
  renderBrushes();
  sendSettings();
});
renderBrushes();

function renderSwatches() {
  $('swatches').innerHTML = PAD_COLORS.map((c) =>
    `<button class="swatch${c === S.padColor ? ' on' : ''}" data-color="${c}" style="background:${c}" aria-label="Colour ${c}"></button>`).join('');
}
$('swatches').addEventListener('click', (e) => {
  const c = e.target.dataset && e.target.dataset.color;
  if (!c) return;
  S.padColor = c;
  save();
  renderSwatches();
});
renderSwatches();

// ---------- Talking to output windows ----------
// Bump with every change to the operator or output code: an output window still running older code
// (opened before an update) reloads itself when it hears a newer number.
const BUILD = 40;
function settingsMsg() {
  const s = {};
  OUTPUT_KEYS.forEach((k) => (s[k] = S[k]));
  return { type: 'settings', settings: s, build: BUILD };
}
function sendSettings() { CH.postMessage(settingsMsg()); }

function sendSync(to) {
  const all = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) { all.set(c, o); o += c.length; }
  const groups = [...partChunks].map(([group, pts]) => ({ group, pts }));
  for (const [group, sc] of sheetChunks) groups.push({ group, pts: sc.pts });
  for (const [group, list] of visitorChunks) {
    const pts = new Float32Array(list.reduce((n, c) => n + c.length, 0));
    let q = 0;
    for (const c of list) { pts.set(c, q); q += c.length; }
    if (pts.length) groups.push({ group, pts });
  }
  CH.postMessage({ type: 'sync', to, aspect: rw && rh ? rw / rh : PAPER_RATIO[S.paper], res: Math.max(rw, rh) || LONG_SIDE, pts: all, groups });
  for (const [group, sc] of sheetChunks) CH.postMessage({ type: 'sheet', to, group, box: sc.box, rect: sc.rect, bounds: sc.bounds });
  CH.postMessage(settingsMsg());
}

CH.onmessage = ({ data: m }) => {
  if (!m) return;
  if ((m.type === 'hello' || m.type === 'ping') && !m.preview && m.sw && m.sh) noteScreen(m.sw, m.sh);
  if (m.type === 'hello') { outputs.set(m.id, { preview: m.preview, last: performance.now() }); sendSync(m.id); sendOutline(m.id); sendHighlight(m.id); sendQr(m.id); try { sendGhostDesign(); } catch {} }
  else if (m.type === 'ping') {
    if (!outputs.has(m.id)) { sendSync(m.id); sendOutline(m.id); sendHighlight(m.id); sendQr(m.id); }
    outputs.set(m.id, { preview: m.preview, last: performance.now() });
  }
  else if (m.type === 'bye') outputs.delete(m.id);
  else if (m.type === 'request-clear') doClear();
  else if (m.type === 'request-submit') submitSheet();
  else if (m.type === 'draw') drawRemote(m);
};
CH.postMessage({ type: 'control-hello' });

$('btnOpenOutput').addEventListener('click', () => {
  window.open('output.html', 'ink-projector-output', 'popup,width=1280,height=720');
});

// ---------- Keyboard (and USB buttons that act as keyboards) ----------
window.addEventListener('keydown', (e) => {
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' && e.target.type === 'file') return;
  if (e.code === 'Space' || e.code === 'KeyC') {
    e.preventDefault();
    if (tag === 'button' || tag === 'select') e.target.blur(); // so Space doesn't also press that control
    if (!e.repeat) doClear();
  }
  if ((e.code === 'Enter' || e.code === 'NumpadEnter') && sheetMode() && tag !== 'input' && tag !== 'select' && tag !== 'button') {
    e.preventDefault();
    if (!e.repeat) submitSheet();
  }
});

// ---------- Building outline ----------
// The outline is a line mask of the building. On the drawing pad it's a faint guide that is
// never captured. On the output it can glow. For paper, it's printed in light blue as a template.
const OUTLINE_LONG = 960;
let building = null;          // { w, h, mask, aspect }
let buildingImg = null;       // uploaded image (not saved between reloads)
const outlineCv = document.createElement('canvas');

function makeSampleBuilding() {
  const c = document.createElement('canvas');
  c.width = 1200; c.height = 860;
  const x = c.getContext('2d');
  x.fillStyle = '#fff';
  x.fillRect(0, 0, c.width, c.height);
  x.strokeStyle = '#000';
  x.lineWidth = 5;
  x.lineJoin = 'round';
  const rect = (l, t, r, b) => x.strokeRect(l, t, r - l, b - t);
  const ln = (pts) => { x.beginPath(); pts.forEach(([a, b], k) => (k ? x.lineTo(a, b) : x.moveTo(a, b))); x.stroke(); };
  ln([[20, 820], [1180, 820]]);                       // ground
  rect(180, 190, 860, 820);                           // main block
  ln([[165, 190], [875, 190]]);                       // cornice
  rect(180, 150, 860, 190);                           // parapet
  for (let r = 0; r < 4; r++) {
    for (let col = 0; col < 5; col++) {
      if (r === 3 && col === 2) continue;
      const l = 228 + col * 125, t = 240 + r * 135;
      rect(l, t, l + 70, t + 92);
      ln([[l + 35, t], [l + 35, t + 92]]);
    }
  }
  x.beginPath();                                      // arched door
  x.moveTo(470, 820); x.lineTo(470, 700); x.arc(520, 700, 50, Math.PI, 0); x.lineTo(570, 820);
  x.stroke();
  rect(860, 100, 1040, 820);                          // tower
  ln([[845, 100], [950, 25], [1055, 100]]);
  for (let r = 0; r < 5; r++) for (let col = 0; col < 2; col++) rect(895 + col * 70, 140 + r * 125, 935 + col * 70, 205 + r * 125);
  rect(40, 480, 180, 820);                            // low wing
  ln([[30, 480], [190, 480]]);
  rect(75, 560, 145, 650); rect(75, 690, 145, 780);
  return c;
}

// The central doorway from your photo, traced as clean lines (photo pixel coordinates,
// cropped to the middle bay: pilaster to pilaster, cornice to the bottom step).
function makeDoorway() {
  const X0 = 220, Y0 = 0, K = 2;
  const c = document.createElement('canvas');
  c.width = (705 - X0) * K; c.height = (752 - Y0) * K;
  const x = c.getContext('2d');
  x.fillStyle = '#fff';
  x.fillRect(0, 0, c.width, c.height);
  x.setTransform(K, 0, 0, K, -X0 * K, -Y0 * K);
  x.strokeStyle = '#000';
  x.lineWidth = 2.6;
  x.lineJoin = 'round';
  x.lineCap = 'round';
  const rect = (l, t, r, b) => x.strokeRect(l, t, r - l, b - t);
  const ln = (...pts) => { x.beginPath(); pts.forEach(([a, b], k) => (k ? x.lineTo(a, b) : x.moveTo(a, b))); x.stroke(); };
  const arc = (cx, cy, r) => { x.beginPath(); x.arc(cx, cy, r, Math.PI, 0); x.stroke(); };

  // Entablature
  ln([240, 8], [685, 8]);
  ln([240, 30], [685, 30]);
  ln([240, 8], [240, 30]); ln([685, 8], [685, 30]);
  ln([270, 30], [270, 85]); ln([655, 30], [655, 85]);
  ln([262, 85], [663, 85]);
  ln([266, 97], [659, 97]);
  ln([262, 112], [663, 112]);

  // Outer pilasters: capital, shaft, base, pedestal
  for (const [l, r, pl, pr, baseY, pedY, ground] of [[278, 335, 250, 346, 525, 545, 682], [588, 650, 576, 668, 520, 550, 688]]) {
    rect(l - 10, 112, r + 10, 126);
    rect(l - 5, 126, r + 5, 150);
    rect(l, 150, r, baseY);
    rect(l - 8, baseY, r + 8, pedY);
    rect(pl, pedY, pr, ground);
  }

  // Inner pilasters with impost caps
  rect(337, 282, 370, 605);
  rect(551, 282, 585, 605);
  rect(333, 264, 374, 282);
  rect(547, 264, 589, 282);

  // Arches: the stone archivolt and the door opening
  arc(461, 265, 124);
  arc(461, 270, 93);

  // Doors
  ln([368, 270], [368, 600]); ln([554, 270], [554, 600]);
  ln([461, 177], [461, 600]);
  for (const [l, r] of [[380, 452], [470, 542]]) {
    const m = (l + r) / 2;
    x.beginPath(); x.arc(m, 283, 6, 0, Math.PI * 2); x.stroke();
    rect(l, 298, r, 418);
    rect(l + 9, 306, r - 9, 410);
    rect(l, 425, r, 445);
    rect(l + 12, 455, r - 12, 476);
    rect(l, 486, r, 505);
    rect(l, 512, r, 570);
    rect(l + 9, 520, r - 9, 562);
  }

  // Lantern and its arms
  ln([461, 122], [461, 175]);
  ln([447, 175], [475, 175], [486, 190], [436, 190], [447, 175]);
  ln([440, 190], [447, 262], [475, 262], [482, 190]);
  ln([368, 183], [438, 204]);
  ln([555, 183], [484, 204]);

  // Plaque and small round plate on the right pilaster
  rect(600, 578, 648, 602);
  x.beginPath(); x.arc(621, 405, 9, 0, Math.PI * 2); x.stroke();

  // Threshold and steps
  rect(345, 600, 578, 632);
  rect(315, 640, 605, 673);
  rect(275, 673, 647, 706);
  rect(230, 706, 690, 745);
  return c;
}

// Mapped shapes: boxes the operator adds and pins onto the real wall by their four corners
// (Map the shapes panel). Flat, each shape is a tile with its own proportions; the tiles are laid
// out in rows to make the drawing area, so the pad, the colouring-book limits and the particles all
// work as usual. On the output, each tile is warped onto its corners on the wall.
const SHAPE_COLORS = ['#ffd27a', '#7ad7ff', '#ff9ec7', '#9effa8', '#c9a7ff', '#ffb27a', '#7affe4', '#ff7a7a'];
const TILE_H = 600, TILE_GAP = 70, TILE_MARGIN = 70, TILES_PER_ROW = 3;
function defaultShapes() {
  return [
    { id: 'shape-1', name: 'Box 1', aspect: 0.8, quad: [[0.12, 0.2], [0.42, 0.2], [0.42, 0.8], [0.12, 0.8]] },
    { id: 'shape-2', name: 'Box 2', aspect: 0.8, quad: [[0.58, 0.2], [0.88, 0.2], [0.88, 0.8], [0.58, 0.8]] },
  ];
}
if (!Array.isArray(S.shapes) || !S.shapes.length) S.shapes = defaultShapes();

function shapeLayout() {
  const rows = [];
  S.shapes.forEach((sh, i) => { (rows[(i / TILES_PER_ROW) | 0] ||= []).push(sh); });
  const rowW = rows.map((r) => r.reduce((a, sh) => a + TILE_H * sh.aspect, 0) + TILE_GAP * (r.length - 1));
  const W = Math.round(Math.max(...rowW) + 2 * TILE_MARGIN);
  const H = Math.round(rows.length * TILE_H + (rows.length - 1) * TILE_GAP + 2 * TILE_MARGIN);
  const tiles = [];
  rows.forEach((r, ri) => {
    let x = (W - rowW[ri]) / 2;
    const y = TILE_MARGIN + ri * (TILE_H + TILE_GAP);
    for (const sh of r) { const w = TILE_H * sh.aspect; tiles.push({ id: sh.id, x, y, w, h: TILE_H }); x += w + TILE_GAP; }
  });
  return { W, H, tiles };
}
function makeShapesOutline() {
  const L = shapeLayout();
  const c = document.createElement('canvas');
  c.width = L.W; c.height = L.H;
  const x = c.getContext('2d');
  x.fillStyle = '#fff';
  x.fillRect(0, 0, c.width, c.height);
  x.strokeStyle = '#000';
  x.lineWidth = Math.max(5, L.W / 240);
  for (const t of L.tiles) x.strokeRect(t.x, t.y, t.w, t.h);
  return c;
}

// The pieces the output window warps onto the wall: each mapped shape (with its corners), or
// otherwise the whole picture (which the output can pin itself with M). Fractions of the drawing area.
function mapParts() {
  if (building && S.outlineSrc === 'shapes') {
    const pl = placeIn(areaAspect(), outlineMargin());
    const L = shapeLayout();
    return {
      sig: 'shapes', guides: !!S.mapGuides,
      parts: L.tiles.map((t) => {
        const sh = S.shapes.find((x) => x.id === t.id);
        return {
          id: t.id, name: sh.name, quad: sh.quad,
          x: pl.x + (t.x / L.W) * pl.w, y: pl.y + (t.y / L.H) * pl.h,
          w: (t.w / L.W) * pl.w, h: (t.h / L.H) * pl.h,
        };
      }),
    };
  }
  return { sig: 'whole', parts: [{ id: 'whole', name: 'Picture', x: 0, y: 0, w: 1, h: 1 }] };
}
function sendParts(to) { CH.postMessage({ type: 'parts', to, aspect: areaAspect(), ...mapParts() }); }
// Long side of the drawing pad in capture pixels. Phone drawings get more detail.
const padLong = () => (S.source === 'photos' || S.source === 'phones' ? PHOTO_LONG_SIDE : LONG_SIDE);

function buildOutline() {
  updateOutlineFields();
  if (!S.outlineOn) { building = null; afterOutlineChange(); return; }
  const useUpload = S.outlineSrc === 'upload' && buildingImg;
  const src = useUpload ? buildingImg
    : S.outlineSrc === 'door' ? makeDoorway()
    : S.outlineSrc === 'shapes' ? makeShapesOutline()
    : makeSampleBuilding();
  const sw = src.naturalWidth || src.width, sh = src.naturalHeight || src.height;
  const k = OUTLINE_LONG / Math.max(sw, sh);
  const w = Math.round(sw * k), h = Math.round(sh * k);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(src, 0, 0, w, h);
  const mask = outlineFromImage(x.getImageData(0, 0, w, h), useUpload ? S.outlineMode : 'lines', S.outlineDetail);
  building = { w, h, mask, aspect: w / h };
  computeRegions();
  outlineCv.width = w; outlineCv.height = h;
  const o = outlineCv.getContext('2d');
  const id = o.createImageData(w, h);
  for (let i = 0, j = 0; i < w * h; i++, j += 4) {
    id.data[j] = id.data[j + 1] = id.data[j + 2] = 255;
    id.data[j + 3] = mask[i];
  }
  o.putImageData(id, 0, 0);
  afterOutlineChange();
}

function updateOutlineFields() {
  $('outlineFields').hidden = !S.outlineOn;
  const up = S.outlineSrc === 'upload';
  $('fieldBuildingFile').hidden = !up;
  $('fieldOutlineMode').hidden = !up;
  $('fieldOutlineDetail').hidden = !up || S.outlineMode !== 'photo';
}

// Shape of the drawing area (width / height)
function areaAspect() {
  if (isPad()) return building ? building.aspect : (PAPER_RATIO[S.paper] || 1.4142);
  return rw && rh ? rw / rh : (PAPER_RATIO[S.paper] || 1.4142);
}

// Where the building sits inside an area of this shape, as fractions of the area.
// On screen it fills the pad; on paper it keeps a margin so it prints and detects cleanly.
function placeIn(aspect, margin, objAspect = building.aspect) {
  let bw = (1 - 2 * margin) * aspect, bh = bw / objAspect;
  if (bh > 1 - 2 * margin) { bh = 1 - 2 * margin; bw = bh * objAspect; }
  return { x: (aspect - bw) / 2 / aspect, y: (1 - bh) / 2, w: bw / aspect, h: bh };
}
const outlineMargin = () => (isPad() ? 0 : 0.08);

function afterOutlineChange() {
  updatePadGuide();
  if (wallViewReady) updateWallView();
  sendOutline();
  sendHighlight();
}

function updatePadGuide() {
  if (!building || !isPad() || S.guideOpacity <= 0) { pad.style.backgroundImage = 'none'; return; }
  const g = document.createElement('canvas');
  g.width = building.w; g.height = building.h;
  const gx = g.getContext('2d');
  gx.drawImage(outlineCv, 0, 0);
  gx.globalCompositeOperation = 'source-in';
  gx.fillStyle = `rgba(60, 110, 210, ${S.guideOpacity})`;
  gx.fillRect(0, 0, g.width, g.height);
  if (S.source === 'photos' && activeSection) {
    gx.globalCompositeOperation = 'destination-over';
    gx.drawImage(tintCanvas(regionCanvas(activeSection), 'rgba(255, 179, 71, 0.35)'), 0, 0);
  }
  pad.style.backgroundImage = `url(${g.toDataURL()})`;
}

function sendOutline(to) {
  sendParts(to);
  if (!building || !S.outlineOut) { CH.postMessage({ type: 'outline', to, on: false }); return; }
  const aspect = areaAspect();
  CH.postMessage({
    type: 'outline', to, on: true, aspect,
    place: placeIn(aspect, outlineMargin()),
    w: building.w, h: building.h, mask: building.mask,
  });
}

$('buildingFile').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const img = new Image();
  img.onload = () => {
    buildingImg = img;
    S.outlineSrc = 'upload';
    document.querySelector('[data-key="outlineSrc"]').value = 'upload';
    save();
    buildOutline();
  };
  img.src = URL.createObjectURL(file);
});

// A printable sheet with the outline in light blue. Light blue is far below the ink
// darkness threshold, so the camera ignores it and captures only what's drawn on top.
$('btnTemplate').addEventListener('click', () => {
  if (!building) return;
  const ratio = PAPER_RATIO[S.paper] || 1.4142;
  const landscape = building.aspect >= 1;
  const W = landscape ? 2400 : Math.round(2400 / ratio), H = landscape ? Math.round(2400 / ratio) : 2400;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const x = c.getContext('2d');
  x.fillStyle = '#fff';
  x.fillRect(0, 0, W, H);
  const p = placeIn(W / H, 0.08);
  const t = document.createElement('canvas');
  t.width = building.w; t.height = building.h;
  const tx = t.getContext('2d');
  tx.drawImage(outlineCv, 0, 0);
  tx.globalCompositeOperation = 'source-in';
  tx.fillStyle = '#a9cdf9';
  tx.fillRect(0, 0, t.width, t.height);
  x.drawImage(t, p.x * W, p.y * H, p.w * W, p.h * H);
  const url = c.toDataURL('image/png');
  const size = S.paper === 'letter' ? 'letter' : 'A4';
  const win = window.open('', '_blank');
  if (!win) return;
  win.document.write(`<!doctype html><title>Building template</title><style>@page{size:${size} ${landscape ? 'landscape' : 'portrait'};margin:0}html,body{margin:0;height:100%}img{width:100%;height:100%;object-fit:contain;display:block}</style><img src="${url}" onload="setTimeout(()=>print(),300)">`);
  win.document.close();
});

// ---------- Drawing limits ----------
// The outline's lines split the picture into shapes (door panels, arch, pilasters, steps…).
// Shapes that reach the picture's edge are "outside" the doorway.
//   shape  — a stroke stays inside the shape it started in, like a colouring book
//   inside — strokes can go anywhere within the doorway's silhouette
//   free   — no limits
function computeRegions() {
  const { w, h, mask } = building;
  const n = w * h;
  const wall = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (mask[i] > 60) wall[i] = 1;
  // Thicken lines by a pixel so small gaps in the drawing still separate shapes
  const thick = new Uint8Array(wall);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (wall[i]) { thick[i - 1] = thick[i + 1] = thick[i - w] = thick[i + w] = 1; }
    }
  }
  const labels = new Int32Array(n);
  const outside = [false];
  const stack = new Int32Array(n);
  let next = 0;
  for (let s0 = 0; s0 < n; s0++) {
    if (thick[s0] || labels[s0]) continue;
    const L = ++next;
    let sp = 0, edge = false;
    stack[sp++] = s0;
    labels[s0] = L;
    while (sp) {
      const i = stack[--sp];
      const x = i % w, y = (i / w) | 0;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) edge = true;
      if (x > 0 && !thick[i - 1] && !labels[i - 1]) { labels[i - 1] = L; stack[sp++] = i - 1; }
      if (x < w - 1 && !thick[i + 1] && !labels[i + 1]) { labels[i + 1] = L; stack[sp++] = i + 1; }
      if (y > 0 && !thick[i - w] && !labels[i - w]) { labels[i - w] = L; stack[sp++] = i - w; }
      if (y < h - 1 && !thick[i + w] && !labels[i + w]) { labels[i + w] = L; stack[sp++] = i + w; }
    }
    outside[L] = edge;
  }
  // Bounding box of every shape, in outline pixels
  const bbox = new Int32Array((next + 1) * 4);
  for (let L = 1; L <= next; L++) { bbox[L * 4] = w; bbox[L * 4 + 1] = h; bbox[L * 4 + 2] = -1; bbox[L * 4 + 3] = -1; }
  for (let i = 0; i < n; i++) {
    const L = labels[i];
    if (!L) continue;
    const x = i % w, y = (i / w) | 0, o = L * 4;
    if (x < bbox[o]) bbox[o] = x;
    if (y < bbox[o + 1]) bbox[o + 1] = y;
    if (x > bbox[o + 2]) bbox[o + 2] = x;
    if (y > bbox[o + 3]) bbox[o + 3] = y;
  }
  building.bbox = bbox;
  building.labels = labels;
  building.outside = outside;
  building.regionCache = new Map();
  building.insideCv = maskCanvas((i) => !labels[i] || !outside[labels[i]]);
}

function maskCanvas(test) {
  const { w, h } = building;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const x = c.getContext('2d');
  const id = x.createImageData(w, h);
  for (let i = 0, j = 3; i < w * h; i++, j += 4) if (test(i)) id.data[j] = 255;
  x.putImageData(id, 0, 0);
  return c;
}

const EMPTY_CLIP = document.createElement('canvas');
EMPTY_CLIP.width = EMPTY_CLIP.height = 1;

function clipForStroke(p) {
  if (!drawsLive() || !building || !building.labels || S.drawLimit === 'free') return null;
  if (S.drawLimit === 'inside') return building.insideCv;
  const { w, h, labels, outside } = building;
  const bx = Math.round((p[0] / padRaster.width) * w), by = Math.round((p[1] / padRaster.height) * h);
  // Started on a line? Use the nearest shape.
  let L = 0;
  for (let r = 0; r <= 10 && !L; r++) {
    for (let dy = -r; dy <= r && !L; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const x = bx + dx, y = by + dy;
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        if (labels[y * w + x]) { L = labels[y * w + x]; break; }
      }
    }
  }
  if (!L || outside[L]) return EMPTY_CLIP; // outside the doorway: nothing is drawn
  return regionCanvas(L);
}

function regionCanvas(L) {
  let c = building.regionCache.get(L);
  if (!c) { c = maskCanvas((i) => building.labels[i] === L); building.regionCache.set(L, c); }
  return c;
}

function labelAt(p) {
  const { w, h, labels } = building;
  const bx = Math.round((p[0] / padRaster.width) * w), by = Math.round((p[1] / padRaster.height) * h);
  for (let r = 0; r <= 10; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const x = bx + dx, y = by + dy;
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        if (labels[y * w + x]) return labels[y * w + x];
      }
    }
  }
  return 0;
}

// ---------- Photo submissions ----------
// You open one shape of the doorway at a time. It glows on the output next to a QR code.
// Visitors draw on that shape's printed template, photograph it on their phone (submit.html),
// and the phone sends just the ink. Drawings wait here until you approve them; approved ones
// are fitted into the shape, cut to its outline, and become particles like everything else.
const API = '/api/ink';
const OPKEY_STORE = 'inkProjector.opKey';
let activeSection = 0;       // label of the open shape (0 = none)
let pendingReplay = false;   // re-draw approved drawings after a reload
let pollTimer = 0;
let queueIds = null;
const placed = new Set();    // submission ids already drawn on the pad

async function api(op, body) {
  let key = '';
  try { key = localStorage.getItem(OPKEY_STORE) || ''; } catch {}
  const opts = body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-operator-key': key }, body: JSON.stringify(body) }
    : { headers: { 'x-operator-key': key }, cache: 'no-store' };
  const r = await fetch(`${API}?op=${op}`, opts);
  if (r.status === 404 && op.startsWith('item')) throw new Error('missing');
  if (r.status === 401) {
    const k = prompt('Enter the operator key for photo submissions:');
    if (k) { try { localStorage.setItem(OPKEY_STORE, k); } catch {} return api(op, body); }
    throw new Error('operator key required');
  }
  if (r.status === 404) throw new Error('offline');
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

const submitUrl = () => new URL('submit.html', location.href).href;
const drawUrl = () => new URL('draw.html', location.href).href;
// Phones need the template paper's proportions to find the shape on the sheet
function sendPaperSize() {
  api('setState', { section: null, paperRatio: PAPER_RATIO[S.paper] || 1.2941 }).catch(() => {});
}
function setSubsStatus(t) { $('subsStatus').textContent = t; }

function photosModeChanged() {
  clearInterval(pollTimer);
  if (S.source !== 'photos') { sendHighlight(); sendQr(); updatePadGuide(); return; }
  if (!S.outlineOn) {
    S.outlineOn = true;
    save();
    document.querySelector('[data-key="outlineOn"]').checked = true;
    buildOutline();
  }
  $('submitLink').href = submitUrl();
  $('submitLink').textContent = submitUrl();
  placed.clear();
  seenApproved.clear();
  pendingReplay = true;
  queueIds = null;
  sendPaperSize();
  setActive(0, false); // visitors choose the part on their phone; nothing is "opened" here
  pollQueue();
  pollTimer = setInterval(pollQueue, 1500);
}

function sectionBox(L) {
  const b = building.bbox, o = L * 4;
  return { x: b[o], y: b[o + 1], w: b[o + 2] - b[o] + 1, h: b[o + 3] - b[o + 1] + 1 };
}
const sectionAspect = (L) => { const b = sectionBox(L); return b.w / b.h; };

function tintCanvas(src, color) {
  const t = document.createElement('canvas');
  t.width = src.width; t.height = src.height;
  const x = t.getContext('2d');
  x.drawImage(src, 0, 0);
  x.globalCompositeOperation = 'source-in';
  x.fillStyle = color;
  x.fillRect(0, 0, t.width, t.height);
  return t;
}

// The doorway with one shape filled in: for the phone page and the printed template
function locatorCanvas(L, lineColor, fillColor, bg) {
  const c = document.createElement('canvas');
  c.width = building.w; c.height = building.h;
  const x = c.getContext('2d');
  if (bg) { x.fillStyle = bg; x.fillRect(0, 0, c.width, c.height); }
  x.drawImage(tintCanvas(regionCanvas(L), fillColor), 0, 0);
  x.drawImage(tintCanvas(outlineCv, lineColor), 0, 0);
  return c;
}

function sectionThumb(L) {
  const src = locatorCanvas(L, '#2c2f37', '#ffb347', '#ffffff');
  const t = document.createElement('canvas');
  t.height = 260; t.width = Math.round(260 * building.aspect);
  const x = t.getContext('2d');
  x.imageSmoothingQuality = 'high';
  x.drawImage(src, 0, 0, t.width, t.height);
  return t.toDataURL('image/png');
}

function setActive(L, push = true) {
  activeSection = L;
  const thumb = L ? sectionThumb(L) : '';
  $('sectionThumb').hidden = !L;
  if (L) $('sectionThumb').src = thumb;
  $('sectionText').textContent = L
    ? 'This shape is open for drawing and glows on the output. Click another shape to switch.'
    : 'No section is open. Click a shape on the doorway to open it for drawing.';
  $('btnTemplateSection').disabled = $('btnCloseSection').disabled = !L;
  updatePadGuide();
  sendHighlight();
  sendQr();
  queueIds = null; // re-label queue items for the new section
  updateStatus();
  if (push) {
    api('setState', { section: L || null, aspect: L ? sectionAspect(L) : 1, paperRatio: PAPER_RATIO[S.paper] || 1.4142, thumb })
      .catch((e) => setSubsStatus(`Couldn't update the phones: ${e.message}`));
  }
}

function pickSection(p) {
  if (!building || !building.labels) return;
  const L = labelAt(p);
  if (!L || building.outside[L]) return;
  setActive(L);
}

$('btnCloseSection').addEventListener('click', () => setActive(0));
$('btnPartTemplates').addEventListener('click', printPartTemplates);

// One click to make drawings easy to read: still, solid dots with only a soft glow
function applyPreset(values) {
  for (const [key, v] of Object.entries(values)) {
    S[key] = v;
    const el = document.querySelector(`[data-key="${key}"]`);
    if (el) { if (el.type === 'checkbox') el.checked = !!v; else el.value = v; }
  }
  save();
  refreshOutputs();
  sendSettings();
}
$('btnCrisp').addEventListener('click', () => applyPreset({ motion: 0, wisps: 0, trails: 0, glow: 0.2, pulse: 0.1, size: '2', brightness: 0.9 }));
$('btnDreamy').addEventListener('click', () => applyPreset({ motion: 0.5, wisps: 0.3, trails: 0.55, glow: 0.6, pulse: 0.4, size: '1', brightness: 0.8 }));
$('btnTemplateSection').addEventListener('click', () => { if (activeSection) printSectionTemplate(activeSection); });

function sendHighlight(to) {
  if (S.source !== 'photos' || !building || !building.bbox || !activeSection) {
    CH.postMessage({ type: 'highlight', to, on: false });
    return;
  }
  const L = activeSection, bx = sectionBox(L);
  const mask = new Uint8Array(bx.w * bx.h);
  for (let y = 0; y < bx.h; y++) {
    for (let x = 0; x < bx.w; x++) {
      if (building.labels[(bx.y + y) * building.w + bx.x + x] === L) mask[y * bx.w + x] = 255;
    }
  }
  const area = areaAspect(), op = placeIn(area, outlineMargin());
  CH.postMessage({
    type: 'highlight', to, on: true, aspect: area,
    place: {
      x: op.x + (bx.x / building.w) * op.w, y: op.y + (bx.y / building.h) * op.h,
      w: (bx.w / building.w) * op.w, h: (bx.h / building.h) * op.h,
    },
    w: bx.w, h: bx.h, mask,
  });
}

function sendQr(to) {
  const phones = S.source === 'phones';
  CH.postMessage({
    type: 'qr', to, on: (S.source === 'photos' || phones) && !!S.showQr,
    url: phones ? drawUrl() : submitUrl(),
    caption: phones ? 'Scan to draw<br>on the wall' : 'Scan to draw<br>on the doorway',
  });
}

let pollBusy = false;
async function pollQueue() {
  if (S.source !== 'photos' || pollBusy) return;
  pollBusy = true;
  try {
    const { items } = await api('pending');
    if (S.autoApprove && items.length) {
      // Testing mode: show drawings as soon as they arrive, oldest first
      for (const it of [...items].reverse()) {
        await api('decide', { id: it.id, approve: true });
        it.frame ? placePart(it) : placeSubmission(it);
      }
      setSubsStatus(`Auto-approved ${items.length}`);
      renderQueue([]);
      await syncApproved();
      return;
    }
    setSubsStatus(items.length ? `${items.length} waiting` : 'Listening for drawings');
    renderQueue(items);
    await syncApproved();
  } catch (e) {
    setSubsStatus(e.message === 'offline' ? 'Needs the local server or Vercel' : "Can't reach the server");
  } finally {
    pollBusy = false;
  }
}

function renderQueue(items) {
  const ids = items.map((i) => i.id).join(',');
  if (ids === queueIds) return;
  queueIds = ids;
  const q = $('queue');
  if (!items.length) { q.innerHTML = '<p class="note">No drawings waiting.</p>'; return; }
  q.innerHTML = '';
  for (const it of [...items].reverse()) { // oldest first
    const card = document.createElement('div');
    card.className = 'sub-card';
    const img = new Image();
    img.src = it.png;
    img.alt = 'Submitted drawing';
    const meta = document.createElement('div');
    meta.className = 'meta';
    const time = new Date(it.ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const where = it.frameName ? ` · for <b>${it.frameName}</b>` : it.section === activeSection ? '' : ' · for a different shape';
    meta.innerHTML = `<span>${time}${where}</span>` +
      '<div class="btn-row"><button class="approve">Approve</button><button class="reject">Reject</button></div>';
    meta.querySelector('.approve').addEventListener('click', () => decide(it, true, card));
    meta.querySelector('.reject').addEventListener('click', () => decide(it, false, card));
    card.append(img, meta);
    q.append(card);
  }
}

async function decide(it, approve, card) {
  card.style.opacity = '0.4';
  card.querySelectorAll('button').forEach((b) => (b.disabled = true));
  try {
    await api('decide', { id: it.id, approve });
    if (approve) (it.frame ? placePart(it) : placeSubmission(it));
    queueIds = null;
    pollQueue();
  } catch (e) {
    card.style.opacity = '';
    card.querySelectorAll('button').forEach((b) => (b.disabled = false));
    setSubsStatus(`Couldn't save that: ${e.message}`);
  }
}

// Fit an approved drawing into its shape's box and cut it to the shape's outline
function placeSubmission(it) {
  if (placed.has(it.id) || !building || !building.bbox) return;
  const L = it.section;
  if (!L || L >= building.outside.length || building.outside[L]) return;
  placed.add(it.id);
  const img = new Image();
  img.onload = () => {
    const bx = sectionBox(L);
    const kx = padRaster.width / building.w, ky = padRaster.height / building.h;
    const bb = { x0: bx.x * kx, y0: bx.y * ky, x1: (bx.x + bx.w) * kx, y1: (bx.y + bx.h) * ky };
    paintClipped(bb, regionCanvas(L), (g, s) => {
      g.imageSmoothingEnabled = true;
      g.drawImage(img, bb.x0 * s, bb.y0 * s, (bb.x1 - bb.x0) * s, (bb.y1 - bb.y0) * s);
    });
  };
  img.src = it.png;
}

// ---------- Phone drawings into doorway parts ----------
// Visitors choose a part on their phone and draw on that part's printed template. Each part is a
// real shape on the traced doorway, in the photo's pixel coordinates (see makeDoorway). The phone
// sends exactly the template's shape area, so the drawing maps one-to-one onto the part's box and
// anything past the part's outline is cut off, like the colouring-book mode on the drawing pad.
// A new drawing for a part replaces (fades out) that part's previous drawing.
// Boxes must match DEFAULT_FRAMES in lib/ink-api.js.
function doorHalf(x0, x1, cx, cy, r, left) {
  const p = new Path2D();
  p.moveTo(x0, 600);
  p.lineTo(x0, cy);
  // Up the outer edge, around the quarter arch to its top, then straight down the centre line
  if (left) p.arc(cx, cy, r, Math.PI, Math.PI * 1.5); else p.arc(cx, cy, r, 0, Math.PI * 1.5, true);
  p.lineTo(x1, 600);
  p.closePath();
  return p;
}
function polyPath(pts) {
  const p = new Path2D();
  pts.forEach(([x, y], k) => (k ? p.lineTo(x, y) : p.moveTo(x, y)));
  p.closePath();
  return p;
}
function archBand(cx, cy, r0, r1) {
  const p = new Path2D();
  p.arc(cx, cy, r0, Math.PI, Math.PI * 2);
  p.arc(cx, cy, r1, Math.PI * 2, Math.PI, true);
  p.closePath();
  return p;
}
const DOOR_PARTS = {
  'left-door': { name: 'Left door', path: doorHalf(370, 461, 461, 270, 91, true), box: [370, 179, 460, 598] },
  'right-door': { name: 'Right door', path: doorHalf(552, 461, 461, 270, 91, false), box: [462, 179, 552, 598] },
  'arch': { name: 'Arch', path: archBand(461, 267, 121, 96), box: [340, 146, 582, 267], polar: { cx: 461, cy: 267, r0: 121, r1: 96 } },
  'left-column': { name: 'Left column', path: polyPath([[281, 153], [332, 153], [332, 522], [281, 522]]), box: [281, 153, 332, 522] },
  'right-column': { name: 'Right column', path: polyPath([[591, 153], [647, 153], [647, 517], [591, 517]]), box: [591, 153, 647, 517] },
  'steps': {
    name: 'Steps',
    path: polyPath([[317, 642], [603, 642], [603, 675], [645, 675], [645, 708], [688, 708], [688, 743],
      [232, 743], [232, 708], [277, 708], [277, 675], [317, 675]]),
    box: [232, 642, 688, 743],
  },
};
const partChunks = new Map(); // part id -> Float32Array of its current drawing's particles
const pathCtx = document.createElement('canvas').getContext('2d');

// The rectangle inside a shape that lets a drawing of this aspect be largest.
// Scans the shape on a 1px grid and checks every maximal rectangle (histogram method).
function bestRectIn(part, drawAspect) {
  const [l, t, r, b] = part.box;
  const w = r - l + 1, h = b - t + 1;
  const heights = new Int32Array(w);
  let best = { x: l, y: t, w: 1, h: 1, scale: 0 };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) heights[x] = pathCtx.isPointInPath(part.path, l + x + 0.5, t + y + 0.5) ? heights[x] + 1 : 0;
    const stack = [];
    for (let x = 0; x <= w; x++) {
      const hx = x < w ? heights[x] : 0;
      let start = x;
      while (stack.length && stack[stack.length - 1][1] >= hx) {
        const [sx, sh] = stack.pop();
        const rw_ = x - sx, rh_ = sh;
        const scale = Math.min(rw_ / drawAspect, rh_);
        // Biggest drawing wins; on a tie, the bigger rectangle, so the drawing sits centred in the shape
        if (scale > best.scale * 1.04 || (scale > best.scale * 0.96 && rw_ * rh_ > best.w * best.h)) {
          best = { x: l + sx, y: t + y - sh + 1, w: rw_, h: rh_, scale: Math.max(scale, best.scale) };
        }
        start = sx;
      }
      stack.push([start, hx]);
    }
  }
  return best;
}


const deferredParts = []; // drawings that arrived before the drawing area was set up
function placePart(it) {
  const part = DOOR_PARTS[it.frame];
  if (!part || placed.has(it.id)) return;
  if (!building || !rw) { if (!deferredParts.some((d) => d.id === it.id)) deferredParts.push(it); return; }
  placed.add(it.id);
  const img = new Image();
  img.onload = () => {
    // Photo pixel (doorway trace) -> drawing-area pixel
    const op = placeIn(areaAspect(), outlineMargin());
    const kx = (op.w * rw) / 485, ky = (op.h * rh) / 752;
    const [l, t, r, b] = part.box;
    const boxAspect = (r - l + 1) / (b - t + 1);
    const template = Math.abs(Math.log((img.width / img.height) / boxAspect)) < 0.15;
    const toArea = (px, py) => [op.x * rw + (px - 220) * kx, op.y * rh + py * ky];
    const k = (kx + ky) / 2;

    // A plain-paper drawing is turned sideways when that makes it much bigger in its part
    // (a tall drawing laid along the arch, a wide one stood up in a door). Template photos never turn.
    let src = img;
    const arcStrip = part.polar ? (Math.PI * ((part.polar.r0 + part.polar.r1) / 2)) / (part.polar.r0 - part.polar.r1) : 0;
    const sizeFor = (a) => {
      if (part.polar) { const h = Math.min(arcStrip / a, 1); return h * h * a; }
      const R = bestRectIn(part, a); const h = Math.min(R.w / a, R.h); return h * h * a;
    };
    const fill = S.partFit !== 'fit';
    const targetAspect = part.polar ? arcStrip : boxAspect;
    if (!template) {
      const a0 = img.width / img.height;
      const turn = fill
        ? Math.abs(Math.log(1 / a0 / targetAspect)) < Math.abs(Math.log(a0 / targetAspect)) - 0.2 // less stretching
        : sizeFor(1 / a0) > sizeFor(a0) * 1.3; // bigger
      if (turn) {
        const c = document.createElement('canvas');
        c.width = img.height; c.height = img.width;
        const x = c.getContext('2d');
        x.translate(0, img.width);
        x.rotate(-Math.PI / 2); // a quarter turn left: the drawing's top ends up on the left
        x.drawImage(img, 0, 0);
        src = c;
      }
    }
    const imgAspect = src.width / src.height;

    // Draw the image at a target size and read its ink. When it's shrunk a lot, thicken thin
    // lines by a pixel so they stay solid strokes instead of breaking into dots.
    const sample = (dw, dh) => {
      const c = document.createElement('canvas');
      c.width = dw; c.height = dh;
      const x = c.getContext('2d', { willReadFrequently: true });
      x.imageSmoothingEnabled = true;
      x.drawImage(src, 0, 0, dw, dh);
      const d = x.getImageData(0, 0, dw, dh).data;
      if (dw / src.width < 0.6) {
        const src = new Uint8ClampedArray(d);
        for (let y = 0; y < dh; y++) {
          for (let x2 = 0; x2 < dw; x2++) {
            const j = (y * dw + x2) * 4;
            if (src[j + 3] >= 60) continue;
            for (const [ox, oy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
              const xx = x2 + ox, yy = y + oy;
              if (xx < 0 || yy < 0 || xx >= dw || yy >= dh) continue;
              const q = (yy * dw + xx) * 4;
              if (src[q + 3] >= 60) { d[j] = src[q]; d[j + 1] = src[q + 1]; d[j + 2] = src[q + 2]; d[j + 3] = 255; break; }
            }
          }
        }
      }
      return d;
    };
    const pts = [], cells = [];
    let gw = 1, gh = 1;

    if (!template && part.polar) {
      // A plain-paper drawing on the arch: unroll the band into a strip, fit the drawing, bend it back
      const { cx, cy, r0, r1 } = part.polar;
      const L = Math.PI * ((r0 + r1) / 2) * k, T = (r0 - r1) * k;
      const s2 = Math.min((L * 0.94) / src.width, (T * 0.9) / src.height);
      let dw = Math.max(1, Math.round(src.width * s2)), dh = Math.max(1, Math.round(src.height * s2));
      if (fill) { dw = Math.max(1, Math.round(L * 0.96)); dh = Math.max(1, Math.round(T * 0.92)); } // stretch along the whole arch
      const sw = Math.round(dw * (r0 / ((r0 + r1) / 2))); // sample along the outer edge so the curve has no gaps
      const d = sample(sw, dh);
      gw = sw; gh = dh;
      const u0 = (L - dw) / 2 / L, v0 = (T - dh) / 2 / T;
      for (let i = 0, j = 0; i < sw * dh; i++, j += 4) {
        if (d[j + 3] < 60) continue;
        const u = u0 + (((i % sw) + 0.5) / sw) * (dw / L), v = v0 + ((((i / sw) | 0) + 0.5) / dh) * (dh / T);
        const ang = Math.PI + u * Math.PI, rr = r0 - v * (r0 - r1);
        const [X, Y] = toArea(cx + Math.cos(ang) * rr, cy + Math.sin(ang) * rr);
        pts.push(X / rw, Y / rh, d[j], d[j + 1], d[j + 2]);
        cells.push(i);
      }
    } else {
      // A template photo maps one-to-one onto the part's box; anything else is fitted inside the
      // part without squashing. Either way, anything past the part's outline is cut off.
      let fx, fy, fw, fh;
      if (template) {
        fx = l; fy = t; fw = r - l + 1; fh = b - t + 1;
      } else if (fill) {
        // Stretch over the biggest rectangle inside the part (its whole area for doors and columns)
        const R = bestRectIn(part, boxAspect);
        fx = R.x + R.w * 0.02; fy = R.y + R.h * 0.02; fw = R.w * 0.96; fh = R.h * 0.96;
      } else {
        const R = bestRectIn(part, imgAspect);
        const sc = Math.min((R.w * 0.94) / imgAspect, R.h * 0.94);
        fw = sc * imgAspect; fh = sc;
        fx = R.x + (R.w - fw) / 2; fy = R.y + (R.h - fh) / 2;
      }
      const [bx, by] = toArea(fx, fy);
      const dw = Math.max(1, Math.round(fw * kx)), dh = Math.max(1, Math.round(fh * ky));
      const d = sample(dw, dh);
      gw = dw; gh = dh;
      for (let i = 0, j = 0; i < dw * dh; i++, j += 4) {
        if (d[j + 3] < 60) continue;
        const u = (i % dw) + 0.5, v = ((i / dw) | 0) + 0.5;
        if (!pathCtx.isPointInPath(part.path, fx + u / kx, fy + v / ky)) continue; // cut at the border
        pts.push((bx + u) / rw, (by + v) / rh, d[j], d[j + 1], d[j + 2]);
        cells.push(i);
      }
    }
    const old = partChunks.get(it.frame);
    if (old) {
      CH.postMessage({ type: 'release', group: it.frame });
      pointCount -= old.length / 5;
    }
    const arr = new Float32Array(pts);
    partChunks.set(it.frame, arr);
    pointCount += arr.length / 5;
    // Reveal it as if it were being drawn, over S.drawTime seconds
    let delays = null;
    if (S.drawTime > 0 && cells.length) {
      delays = drawOrder(cells, gw, gh);
      for (let k = 0; k < delays.length; k++) delays[k] *= S.drawTime;
    }
    CH.postMessage({ type: 'add', aspect: rw / rh, res: Math.max(rw, rh), pts: arr, group: it.frame, delays });
    redrawPartsOnPad();
  };
  img.src = it.png;
}

// A photo doesn't record stroke order, so guess one that looks hand-drawn: separate marks one
// after another from left to right, and within a mark, grow outward from its leftmost point
// along the stroke (breadth-first through touching pixels), like ink following a pen.
// cells are pixel indices in a gw x gh grid; returns each one's reveal time from 0 to 1.
function drawOrder(cells, gw, gh) {
  const n = cells.length;
  const idx = new Int32Array(gw * gh).fill(-1);
  for (let k = 0; k < n; k++) idx[cells[k]] = k;
  const dist = new Int32Array(n).fill(-1);
  const comp = new Int32Array(n);
  const lens = [];
  const seeds = Array.from({ length: n }, (_, k) => k).sort((a, b) => (cells[a] % gw) - (cells[b] % gw) || cells[a] - cells[b]);
  const queue = new Int32Array(n);
  for (const s0 of seeds) {
    if (dist[s0] >= 0) continue;
    const id = lens.length;
    let qh = 0, qt = 0, maxD = 0;
    queue[qt++] = s0; dist[s0] = 0; comp[s0] = id;
    while (qh < qt) {
      const k = queue[qh++];
      const c = cells[k], x = c % gw, y = (c / gw) | 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= gw || yy >= gh) continue;
          const q = idx[yy * gw + xx];
          if (q < 0 || dist[q] >= 0) continue;
          dist[q] = dist[k] + 1; comp[q] = id; queue[qt++] = q;
          if (dist[q] > maxD) maxD = dist[q];
        }
      }
    }
    lens.push(maxD + 1);
  }
  // Each mark takes time in proportion to its length, with a short pause between marks
  const GAP = 4;
  let total = 0;
  const start = lens.map((len) => { const s1 = total; total += len + GAP; return s1; });
  const out = new Float32Array(n);
  for (let k = 0; k < n; k++) out[k] = (start[comp[k]] + dist[k]) / total;
  return out;
}

// One printable page per part: the part's shape in light blue (too faint to count as ink),
// placed where the phone expects it, with its name and a small map of the doorway.
function printPartTemplates() {
  if (!building) return;
  const ratio = PAPER_RATIO[S.paper] || 1.2941;
  const paper = S.paper === 'a4' ? ['210mm', '297mm'] : ['8.5in', '11in'];
  const pages = [];
  for (const [id, part] of Object.entries(DOOR_PARTS)) {
    const [l, t, r, b] = part.box;
    const aspect = (r - l + 1) / (b - t + 1);
    const landscape = aspect >= 1;
    const W = landscape ? 2400 : Math.round(2400 / ratio), H = landscape ? Math.round(2400 / ratio) : 2400;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const x = c.getContext('2d');
    x.fillStyle = '#fff';
    x.fillRect(0, 0, W, H);
    const p = placeIn(W / H, 0.08, aspect);
    const sx = (p.w * W) / (r - l + 1), sy = (p.h * H) / (b - t + 1);
    x.save();
    x.translate(p.x * W - l * sx, p.y * H - t * sy);
    x.scale(sx, sy);
    x.fillStyle = '#f1f7fe';
    x.fill(part.path);
    x.lineWidth = Math.max(5, W / 420) / sx;
    x.strokeStyle = '#a9cdf9';
    x.lineJoin = 'round';
    x.stroke(part.path);
    x.restore();
    // Name and doorway map in the margins (outside the area the phone reads)
    const m = Math.round(Math.min(W, H) * 0.08);
    x.fillStyle = '#a9cdf9';
    x.textBaseline = 'middle';
    x.font = `600 ${Math.round(m * 0.42)}px -apple-system, Helvetica, sans-serif`;
    x.fillText(part.name.toUpperCase(), Math.round(W * 0.04), Math.round(m * 0.5));
    const lh = Math.round(m * 0.8), lw = Math.round(lh * building.aspect);
    const lx = Math.round(W * 0.03), ly = H - lh - Math.round(m * 0.1);
    const loc = document.createElement('canvas');
    loc.width = building.w; loc.height = building.h;
    const lc = loc.getContext('2d');
    lc.save();
    lc.scale(building.w / 485, building.h / 752);
    lc.translate(-220, 0);
    lc.fillStyle = '#d3e5fd';
    lc.fill(part.path);
    lc.restore();
    lc.drawImage(tintCanvas(outlineCv, '#a9cdf9'), 0, 0);
    x.drawImage(loc, lx, ly, lw, lh);
    x.font = `${Math.round(lh * 0.3)}px -apple-system, Helvetica, sans-serif`;
    x.fillText('Draw inside the shape with a dark marker. Then scan the QR code by the doorway and choose "' + part.name + '".', lx + lw + 24, ly + lh / 2);
    pages.push({ url: c.toDataURL('image/png'), landscape });
  }
  const win = window.open('', '_blank');
  if (!win) return;
  const [pw, ph] = paper;
  win.document.write(`<!doctype html><title>Doorway templates</title><style>
    @page port { size: ${pw} ${ph}; margin: 0 } @page land { size: ${ph} ${pw}; margin: 0 }
    html, body { margin: 0 }
    .pg { break-after: page; } .pg img { display: block; }
    .port { page: port; } .port img { width: ${pw}; height: ${ph}; }
    .land { page: land; } .land img { width: ${ph}; height: ${pw}; }
    </style>${pages.map((p) => `<div class="pg ${p.landscape ? 'land' : 'port'}"><img src="${p.url}"></div>`).join('')}
    <script>Promise.all([...document.images].map(i => i.decode())).then(() => setTimeout(() => print(), 300));<\/script>`);
  win.document.close();
}

// Operator's view: paint every part's current drawing from its particles
function redrawPartsOnPad() {
  padCtx.clearRect(0, 0, pad.width, pad.height);
  const kx = pad.width, ky = pad.height, dot = Math.max(1.5, pad.width / rw);
  for (const arr of partChunks.values()) {
    for (let i = 0; i < arr.length; i += 5) {
      padCtx.fillStyle = `rgb(${arr[i + 2] | 0},${arr[i + 3] | 0},${arr[i + 4] | 0})`;
      padCtx.fillRect(arr[i] * kx - dot / 2, arr[i + 1] * ky - dot / 2, dot, dot);
    }
  }
}

// Show every approved drawing, including ones approved by another window or device,
// in the order they were approved (a later drawing for a part replaces an earlier one).
const seenApproved = new Set();
let clearedAt = 0;
async function syncApproved() {
  if (S.source !== 'photos' || !building || !building.bbox) return;
  if (performance.now() - clearedAt < 2500) return; // let the server finish forgetting them first
  const { ids } = await api('approved');
  for (const id of ids) {
    if (seenApproved.has(id)) continue;
    seenApproved.add(id);
    try { const it = await api(`item&id=${encodeURIComponent(id)}`); it.frame ? placePart(it) : placeSubmission(it); } catch {}
  }
}

// Re-place everything on the doorway (after the sizing setting changes)
function refitParts() {
  for (const [group, arr] of partChunks) {
    CH.postMessage({ type: 'release', group });
    pointCount -= arr.length / 5;
  }
  partChunks.clear();
  placed.clear();
  seenApproved.clear();
  syncApproved().catch(() => {});
}

function replayApproved() {
  pendingReplay = false;
  syncApproved().catch(() => {});
}

// A sheet with just this shape on it (light blue, so it isn't captured as ink),
// placed exactly where the phone page expects it, plus a small map of the doorway.
function printSectionTemplate(L) {
  const ratio = PAPER_RATIO[S.paper] || 1.4142;
  const aspect = sectionAspect(L);
  const landscape = aspect >= 1;
  const W = landscape ? 2400 : Math.round(2400 / ratio), H = landscape ? Math.round(2400 / ratio) : 2400;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const x = c.getContext('2d');
  x.fillStyle = '#fff';
  x.fillRect(0, 0, W, H);

  const bx = sectionBox(L);
  const crop = document.createElement('canvas');
  crop.width = bx.w; crop.height = bx.h;
  crop.getContext('2d').drawImage(regionCanvas(L), bx.x, bx.y, bx.w, bx.h, 0, 0, bx.w, bx.h);
  const p = placeIn(W / H, 0.08, aspect);
  const dx = p.x * W, dy = p.y * H, dw = p.w * W, dh = p.h * H;
  // The shape mask is small, so enlarging it gives stair-stepped curves. Blur it at full
  // print size and cut it at half opacity: the steps melt into smooth edges.
  const smooth = document.createElement('canvas');
  smooth.width = Math.round(dw); smooth.height = Math.round(dh);
  const sx = smooth.getContext('2d', { willReadFrequently: true });
  sx.imageSmoothingEnabled = true;
  sx.filter = `blur(${Math.max(2, Math.round((dw / bx.w) * 0.9))}px)`;
  sx.drawImage(crop, 0, 0, smooth.width, smooth.height);
  sx.filter = 'none';
  const sd = sx.getImageData(0, 0, smooth.width, smooth.height);
  for (let j = 3; j < sd.data.length; j += 4) sd.data[j] = Math.min(255, Math.max(0, (sd.data[j] - 110) * 7));
  sx.putImageData(sd, 0, 0);
  x.imageSmoothingEnabled = true;
  const edge = tintCanvas(smooth, '#a9cdf9');
  const k = Math.max(4, Math.round(W / 400));
  for (let a = 0; a < 16; a++) {
    const ang = (a / 16) * Math.PI * 2;
    x.drawImage(edge, dx + Math.cos(ang) * k, dy + Math.sin(ang) * k);
  }
  x.drawImage(tintCanvas(smooth, '#f1f7fe'), dx, dy);

  const lh = Math.round(Math.min(W, H) * 0.06), lw = Math.round(lh * building.aspect);
  const lx = Math.round(W * 0.03), ly = H - lh - Math.round(Math.min(W, H) * 0.012);
  x.drawImage(locatorCanvas(L, '#a9cdf9', '#d3e5fd'), lx, ly, lw, lh);
  x.fillStyle = '#a9cdf9';
  x.font = `${Math.round(lh * 0.3)}px -apple-system, Helvetica, sans-serif`;
  x.textBaseline = 'middle';
  x.fillText('Draw inside the shape with a dark marker, then scan the QR code by the doorway to send it.', lx + lw + 24, ly + lh / 2);

  const url = c.toDataURL('image/png');
  const size = S.paper === 'letter' ? 'letter' : 'A4';
  const win = window.open('', '_blank');
  if (!win) return;
  win.document.write(`<!doctype html><title>Section template</title><style>@page{size:${size} ${landscape ? 'landscape' : 'portrait'};margin:0}html,body{margin:0;height:100%}img{width:100%;height:100%;object-fit:contain;display:block}</style><img src="${url}" onload="setTimeout(()=>print(),300)">`);
  win.document.close();
}

buildOutline();
start();
photosModeChanged();

// ---------- Map the shapes onto the wall (on this laptop) ----------
// The canvas is a mirror of the projector screen. Drag a shape's corners onto the real corners you
// see on the wall, and the projection follows straight away. The shapes are saved here and on the
// server, so visitors' phones show the same shapes.
const mapCv = $('mapCv');
const mapCtx = mapCv.getContext('2d');
let screenSize = S.screenSize || { w: 1920, h: 1080 }; // the projector window, in CSS pixels
let mapSel = null;   // { id, corner } picked corner (arrow keys nudge it)
let mapDrag = null;
let shapesSyncTimer = 0;
const screenAspect = () => screenSize.w / screenSize.h;

function noteScreen(w, h) {
  if (Math.abs(w - screenSize.w) < 1 && Math.abs(h - screenSize.h) < 1) return;
  screenSize = { w, h };
  S.screenSize = screenSize;
  save();
  if (autoMatchAspects()) { shapesRelaid(); return; } // the projector's shape changed, so the boxes' proportions did
  drawMap();
  syncShapesSoon();
}

function shapeColor(i) { return SHAPE_COLORS[i % SHAPE_COLORS.length]; }

function drawMap() {
  if ($('mapPanel').hidden) return;
  mapCv.style.aspectRatio = `${screenSize.w} / ${screenSize.h}`;
  const dpr = window.devicePixelRatio || 1;
  const cw = mapCv.clientWidth || 600, ch = mapCv.clientHeight || cw / screenAspect();
  if (mapCv.width !== Math.round(cw * dpr) || mapCv.height !== Math.round(ch * dpr)) {
    mapCv.width = Math.round(cw * dpr); mapCv.height = Math.round(ch * dpr);
  }
  const c = mapCtx;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.fillStyle = '#07080a';
  c.fillRect(0, 0, cw, ch);
  c.strokeStyle = 'rgba(255,255,255,0.05)';
  c.lineWidth = 1;
  for (let i = 1; i < 10; i++) {
    c.beginPath(); c.moveTo((cw * i) / 10, 0); c.lineTo((cw * i) / 10, ch); c.stroke();
    c.beginPath(); c.moveTo(0, (ch * i) / 10); c.lineTo(cw, (ch * i) / 10); c.stroke();
  }
  c.font = '600 12px -apple-system, BlinkMacSystemFont, sans-serif';
  S.shapes.forEach((sh, i) => {
    const col = shapeColor(i);
    const q = sh.quad.map(([x, y]) => [x * cw, y * ch]);
    c.beginPath();
    q.forEach(([x, y], k) => (k ? c.lineTo(x, y) : c.moveTo(x, y)));
    c.closePath();
    c.globalAlpha = 0.16; c.fillStyle = col; c.fill();
    c.globalAlpha = 1; c.strokeStyle = col; c.lineWidth = 2; c.stroke();
    const cx = q.reduce((a, p) => a + p[0], 0) / 4, cy = q.reduce((a, p) => a + p[1], 0) / 4;
    c.fillStyle = col; c.textAlign = 'center';
    c.fillText(sh.name, cx, cy + 4);
    c.textAlign = 'left';
    q.forEach(([x, y], k) => {
      const sel = mapSel && mapSel.id === sh.id && mapSel.corner === k;
      c.beginPath(); c.arc(x, y, 8, 0, Math.PI * 2);
      c.lineWidth = 2; c.strokeStyle = sel ? '#fff' : col; c.stroke();
      c.beginPath(); c.arc(x, y, 2, 0, Math.PI * 2); c.fillStyle = sel ? '#fff' : col; c.fill();
      c.fillText('ABCD'[k], x + 10, y - 8);
    });
  });
}

function mapPoint(e) {
  const r = mapCv.getBoundingClientRect();
  return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height, r];
}
function mapHit(u, v, r) {
  let best = null, bd = 14;
  for (const sh of S.shapes) sh.quad.forEach(([x, y], k) => {
    const d = Math.hypot((x - u) * r.width, (y - v) * r.height);
    if (d < bd) { bd = d; best = { id: sh.id, corner: k }; }
  });
  if (best) return best;
  for (let i = S.shapes.length - 1; i >= 0; i--) {
    const q = S.shapes[i].quad;
    let inside = false;
    for (let a = 0, b = 3; a < 4; b = a++) {
      const [xa, ya] = q[a], [xb, yb] = q[b];
      if ((ya > v) !== (yb > v) && u < ((xb - xa) * (v - ya)) / (yb - ya) + xa) inside = !inside;
    }
    if (inside) return { id: S.shapes[i].id, corner: -1 };
  }
  return null;
}

mapCv.addEventListener('pointerdown', (e) => {
  const [u, v, r] = mapPoint(e);
  const hit = mapHit(u, v, r);
  mapCv.focus();
  if (!hit) { mapSel = null; drawMap(); return; }
  if (hit.corner >= 0) mapSel = hit;
  const sh = S.shapes.find((x) => x.id === hit.id);
  mapDrag = { ...hit, u, v, orig: sh.quad.map((p) => p.slice()) };
  mapCv.setPointerCapture(e.pointerId);
  drawMap();
});
mapCv.addEventListener('pointermove', (e) => {
  const [u, v, r] = mapPoint(e);
  if (!mapDrag) {
    const hit = mapHit(u, v, r);
    mapCv.style.cursor = hit ? (hit.corner >= 0 ? 'grab' : 'move') : 'default';
    return;
  }
  const k = e.shiftKey ? 0.2 : 1; // Shift: fine control
  const du = (u - mapDrag.u) * k, dv = (v - mapDrag.v) * k;
  const sh = S.shapes.find((x) => x.id === mapDrag.id);
  if (!sh) return;
  sh.quad = mapDrag.orig.map(([x, y], i) => (mapDrag.corner === -1 || mapDrag.corner === i ? [x + du, y + dv] : [x, y]));
  shapesMoved();
});
['pointerup', 'pointercancel'].forEach((t) => mapCv.addEventListener(t, () => {
  if (!mapDrag) return;
  mapDrag = null;
  if (autoMatchAspects()) shapesRelaid(); // its proportions follow the corners you just moved
  else save();
}));
mapCv.addEventListener('keydown', (e) => {
  const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  const a = arrows[e.code];
  if (!a || !mapSel) return;
  e.preventDefault();
  const sh = S.shapes.find((x) => x.id === mapSel.id);
  if (!sh) return;
  const step = e.shiftKey ? 10 : 1; // projector pixels
  const p = sh.quad[mapSel.corner];
  sh.quad[mapSel.corner] = [p[0] + (a[0] * step) / screenSize.w, p[1] + (a[1] * step) / screenSize.h];
  shapesMoved();
  save();
  // its proportions follow once you've stopped nudging
  clearTimeout(nudgeTimer);
  nudgeTimer = setTimeout(() => { if (autoMatchAspects()) shapesRelaid(); }, 600);
});
let nudgeTimer = 0;
window.addEventListener('resize', () => drawMap());

// Corners moved: the wall follows right away; phones get the new map shortly after
function shapesMoved() {
  sendParts();
  drawMap();
  syncShapesSoon();
}
// Shapes added, removed or reshaped: the drawing area is laid out again, which clears the drawing
function shapesRelaid() {
  save();
  if (pointCount) doClear(true);
  buildOutline();
  renderShapeList();
  drawMap();
  syncShapesSoon();
}

function syncShapesSoon() {
  clearTimeout(shapesSyncTimer);
  shapesSyncTimer = setTimeout(syncShapes, 500);
}
function syncShapes() {
  if (S.source !== 'phones') return;
  const a = areaAspect(), L = padLong();
  const pw = a >= 1 ? L : Math.round(L * a), ph = a >= 1 ? Math.round(L / a) : L;
  const parts = mapParts().parts;
  const shapes = S.shapes.map((sh) => {
    const p = parts.find((x) => x.id === sh.id);
    return { id: sh.id, name: sh.name, aspect: sh.aspect, quad: sh.quad, tw: p ? Math.round(p.w * pw) : 200, th: p ? Math.round(p.h * ph) : 200 };
  });
  api('setShapes', { shapes, screen: screenAspect() })
    .then(() => setPhonesStatus(phoneStatusText()))
    .catch((err) => setPhonesStatus(err.message === 'offline' ? "Can't reach the server" : err.message));
}

// Proportions of the shape as it appears on the wall (from its corners on the projector)
function wallAspect(sh) {
  const q = sh.quad.map(([x, y]) => [x * screenSize.w, y * screenSize.h]);
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  return (d(q[0], q[1]) + d(q[3], q[2])) / Math.max(1, d(q[0], q[3]) + d(q[1], q[2]));
}

// Each box takes its proportions from how it's mapped on the wall, so what lands in it isn't squeezed or
// stretched (a smaller, wider box gets wider drawings). Typing a Width ÷ height yourself keeps yours.
// Returns true if any box changed.
function autoMatchAspects() {
  let changed = false;
  for (const sh of S.shapes) {
    if (sh.aspectManual || !sh.quad) continue;
    const a = Math.round(wallAspect(sh) * 100) / 100;
    if (a > 0.05 && Math.abs(a - sh.aspect) > 0.02) { sh.aspect = Math.min(10, a); changed = true; }
  }
  return changed;
}

function renderShapeList() {
  const box = $('shapeList');
  box.innerHTML = '';
  S.shapes.forEach((sh, i) => {
    const row = document.createElement('div');
    row.className = 'shape-row';
    row.innerHTML = `
      <i class="shape-dot" style="background:${shapeColor(i)}"></i>
      <input class="shape-name" type="text" maxlength="40" aria-label="Shape name">
      <label class="shape-aspect">Width ÷ height <input type="number" min="0.1" max="10" step="0.05" aria-label="Proportions"></label>
      <button class="shape-match" title="Set the proportions from how the shape is mapped on the wall">Match the wall</button>
      <button class="shape-del" title="Remove this shape" aria-label="Remove ${sh.name}">✕</button>`;
    const [name, aspect] = row.querySelectorAll('input');
    name.value = sh.name;
    aspect.value = (+sh.aspect).toFixed(2);
    name.addEventListener('input', () => { sh.name = name.value || `Box ${i + 1}`; save(); sendParts(); drawMap(); syncShapesSoon(); });
    aspect.addEventListener('change', () => {
      const v = parseFloat(aspect.value);
      if (!(v > 0.05)) { aspect.value = (+sh.aspect).toFixed(2); return; }
      sh.aspect = Math.min(10, v);
      sh.aspectManual = true; // yours now: it no longer follows the corners
      shapesRelaid();
    });
    row.querySelector('.shape-match').addEventListener('click', () => { sh.aspectManual = false; sh.aspect = Math.round(wallAspect(sh) * 100) / 100; shapesRelaid(); });
    const del = row.querySelector('.shape-del');
    del.disabled = S.shapes.length < 2;
    del.addEventListener('click', () => { S.shapes = S.shapes.filter((x) => x !== sh); shapesRelaid(); });
    box.append(row);
  });
}

$('btnAddShape').addEventListener('click', () => {
  const n = S.shapes.length;
  const w = 0.22, h = (w * screenSize.w) / screenSize.h / 0.8;
  const x0 = 0.1 + ((n * 0.07) % 0.55), y0 = Math.max(0.05, 0.5 - h / 2 + ((n % 3) - 1) * 0.06);
  S.shapes.push({
    id: `shape-${Date.now().toString(36)}`, name: `Box ${n + 1}`, aspect: 0.8,
    quad: [[x0, y0], [x0 + w, y0], [x0 + w, y0 + h], [x0, y0 + h]],
  });
  shapesRelaid();
});

function initShapes() {
  if (autoMatchAspects()) { save(); try { buildOutline(); } catch {} } // boxes mapped before this followed their corners
  renderShapeList();
  drawMap();
}

// ---------- Phones drawing live (draw.html) ----------
// Visitors pick a shape on their phone and draw. Each stroke arrives in small pieces about a second
// after it was drawn. It's replayed here at the speed it was drawn, with the same brushes and limits
// as the pad, so it appears on the wall as if drawn live.
let strokeNext = -1;          // position in the server's stroke list (-1 = start from now)
let phonePollTimer = 0, phoneDrainTimer = 0, phoneBusy = false;
let phoneStrokeCount = 0;
const phoneStrokes = new Map(); // sid -> { part, brush, size, color, mix, queue, offset, obj, clip, ended, last }

function setPhonesStatus(t) { $('phonesStatus').textContent = t; }
const phoneStatusText = () => (phoneStrokeCount ? `${phoneStrokeCount} stroke${phoneStrokeCount === 1 ? '' : 's'} so far` : 'Waiting for phones');

function phonesModeChanged() {
  clearInterval(phonePollTimer);
  clearInterval(phoneDrainTimer);
  sendQr();
  if (S.source !== 'phones') return;
  if (!S.outlineOn || S.outlineSrc !== 'shapes') {
    S.outlineOn = true;
    S.outlineSrc = 'shapes';
    save();
    document.querySelector('[data-key="outlineOn"]').checked = true;
    document.querySelector('[data-key="outlineSrc"]').value = 'shapes';
    buildOutline();
    updateSourceFields();
  }
  $('drawLink').href = drawUrl();
  $('drawLink').textContent = drawUrl();
  strokeNext = -1;
  phoneStrokes.clear();
  syncShapes();
  pollPhones();
  phonePollTimer = setInterval(pollPhones, 400);
  phoneDrainTimer = setInterval(drainPhones, 16);
}

async function pollPhones() {
  if (S.source !== 'phones' || phoneBusy) return;
  phoneBusy = true;
  try {
    const r = await api(`strokes&since=${strokeNext}`);
    strokeNext = r.next;
    for (const it of r.items || []) queuePiece(it);
    setPhonesStatus(phoneStatusText());
  } catch (err) {
    setPhonesStatus(err.message === 'offline' ? 'Needs the live site or node serve.js' : "Can't reach the server");
  } finally {
    phoneBusy = false;
  }
}

function queuePiece(it) {
  const part = mapParts().parts.find((p) => p.id === it.shape);
  if (!part) return;
  const vid = it.vid || 'anon';
  if (it.clear) { clearVisitor(vid, it.shape); return; }
  if (!Array.isArray(it.pts)) return;
  const now = performance.now();
  let st = phoneStrokes.get(it.sid);
  if (!st) {
    st = { part, brush: it.brush, size: it.size, color: it.color, mix: it.mix, queue: [], offset: null, obj: null, clip: null, ended: false, last: now,
      own: ownerNum(vid, it.shape), group: visitorGroup(vid, it.shape) };
    phoneStrokes.set(it.sid, st);
    phoneStrokeCount++;
  }
  for (const [u, v, pr, t] of it.pts) {
    if (st.offset == null) st.offset = now + 120 - t; // replay at the speed it was drawn
    st.queue.push({ due: st.offset + t, u, v, pr });
  }
  if (it.end) st.ended = true;
  st.last = now;
}

function drainPhones() {
  if (!phoneStrokes.size || !building || !building.labels) return;
  padTick(); // makes sure the pad is set up at the right size before drawing (cheap when nothing's new)
  if (!padRaster.width || !committed) return;
  const now = performance.now();
  let drew = false;
  for (const [sid, st] of phoneStrokes) {
    while (st.queue.length && st.queue[0].due <= now) {
      const { u, v, pr } = st.queue.shift();
      const p = [(st.part.x + u * st.part.w) * padRaster.width, (st.part.y + v * st.part.h) * padRaster.height];
      let marks;
      const eraser = st.brush === 'eraser';
      if (!st.obj) {
        // Always kept inside the shape it was drawn in. Found from the shape's centre: a stroke that
        // starts right on the shape's border (easy on a small sideways phone) would otherwise be lost.
        const L = labelAt([(st.part.x + st.part.w / 2) * padRaster.width, (st.part.y + st.part.h / 2) * padRaster.height]);
        st.clip = L && !building.outside[L] ? regionCanvas(L) : EMPTY_CLIP;
        st.obj = createStroke(eraser ? { brush: 'pen', size: st.size, color: '#ffffff', mix: 0 } : { brush: st.brush, size: st.size, color: st.color, mix: st.mix });
        marks = st.obj.begin(p, pr);
      } else {
        marks = st.obj.move(p, pr);
      }
      if (!marks.length) continue;
      if (eraser) { eraseMarks(st, marks); continue; } // only ever removes this visitor's own lines
      const keep = strokeClip, wasDirty = padDirty;
      strokeClip = st.clip;
      drawMarks(marks);
      strokeClip = keep;
      commitRegion(marksBounds(marks), st.own, st.group); // on the wall right away, tagged as theirs
      padDirty = wasDirty; // already sent, so the whole pad needn't be scanned again for it
      drew = true;
    }
    if (!st.queue.length && (st.ended || now - st.last > 8000)) phoneStrokes.delete(sid);
  }
  if (drew) padVersion++;
}

// ---------- Visitors' own lines: Clear and the eraser on the phone ----------
// Every pad pixel a phone stroke adds is tagged with whose it is (one tag per phone per shape), and its
// particles join that tag's group on the output. A visitor's Clear or eraser then removes only their
// own lines, on the pad and on the wall, and never anyone else's.
let owner = null;                 // per pad pixel: whose it is (0 = the operator / nobody)
const ownerIds = new Map();       // 'vid|shape' -> tag number
const visitorChunks = new Map();  // group -> [Float32Array of particles], for output windows opened later
const ownerNum = (vid, shape) => {
  const k = `${vid}|${shape}`;
  if (!ownerIds.has(k)) ownerIds.set(k, ownerIds.size + 1);
  return ownerIds.get(k);
};
const visitorGroup = (vid, shape) => `v:${vid}:${shape}`;
function ensureOwner() {
  const n = padRaster.width * padRaster.height;
  if (!owner || owner.length !== n) owner = new Int32Array(n);
}
function boxOf(b) {
  const w = padRaster.width, h = padRaster.height;
  const x0 = Math.max(0, Math.floor(b.x0)), y0 = Math.max(0, Math.floor(b.y0));
  const x1 = Math.min(w, Math.ceil(b.x1)), y1 = Math.min(h, Math.ceil(b.y1));
  return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1, bw: x1 - x0, bh: y1 - y0 } : null;
}

// Sends the new ink in one area to the wall, tagged with whose it is (like padTick, for one area)
function commitRegion(bounds, own, group) {
  const b = boxOf(bounds);
  if (!b || !committed) return;
  ensureOwner();
  const w = padRaster.width, h = padRaster.height;
  const d = padRctx.getImageData(b.x0, b.y0, b.bw, b.bh).data;
  const pts = [];
  for (let y = b.y0; y < b.y1; y++) {
    for (let x = b.x0, j = (y - b.y0) * b.bw * 4; x < b.x1; x++, j += 4) {
      const i = y * w + x;
      if (committed[i] || d[j + 3] < 60) continue;
      committed[i] = 1;
      owner[i] = own;
      if (pointCount + pts.length / 5 < MAX_POINTS) pts.push((x + 0.5) / w, (y + 0.5) / h, d[j], d[j + 1], d[j + 2]);
    }
  }
  if (!pts.length) return;
  const arr = new Float32Array(pts);
  pointCount += arr.length / 5;
  if (!visitorChunks.has(group)) visitorChunks.set(group, []);
  visitorChunks.get(group).push(arr);
  CH.postMessage({ type: 'add', aspect: w / h, res: Math.max(w, h), pts: arr, live: true, group });
}

// Removes pixels from the pad and from what later output windows get. tell = also fade them on the wall.
const eraseMaskCv = document.createElement('canvas');
let erasedMark = null;
function erasePixels(idx, group, tell) {
  if (!idx.length) return;
  const w = padRaster.width, h = padRaster.height;
  let x0 = w, y0 = h, x1 = 0, y1 = 0;
  for (const i of idx) {
    const x = i % w, y = (i / w) | 0;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  x0 = Math.max(0, x0 - 1); y0 = Math.max(0, y0 - 1); x1 = Math.min(w - 1, x1 + 1); y1 = Math.min(h - 1, y1 + 1);
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  const mask = new ImageData(bw, bh);
  const hit = (x, y) => { mask.data[((y - y0) * bw + (x - x0)) * 4 + 3] = 255; };
  for (const i of idx) {
    const x = i % w, y = (i / w) | 0;
    committed[i] = 0; owner[i] = 0;
    hit(x, y);
    // also the faint, never-captured edge pixels around the line
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy;
      if (nx >= x0 && nx <= x1 && ny >= y0 && ny <= y1 && !committed[ny * w + nx]) hit(nx, ny);
    }
  }
  padVersion++;
  eraseMaskCv.width = bw; eraseMaskCv.height = bh;
  eraseMaskCv.getContext('2d').putImageData(mask, 0, 0);
  for (const [c, k] of [[padRctx, 1], [padCtx, PAD_SCALE]]) {
    c.save();
    c.globalCompositeOperation = 'destination-out';
    c.imageSmoothingEnabled = false;
    c.drawImage(eraseMaskCv, x0 * k, y0 * k, bw * k, bh * k);
    c.restore();
  }
  // Drop them from the particles kept for output windows opened later
  if (!erasedMark || erasedMark.length !== w * h) erasedMark = new Uint8Array(w * h);
  for (const i of idx) erasedMark[i] = 1;
  const list = visitorChunks.get(group) || [];
  for (let n = 0; n < list.length; n++) {
    const a = list[n], keep = [];
    for (let k = 0; k + 4 < a.length; k += 5) {
      const i = Math.floor(a[k + 1] * h) * w + Math.floor(a[k] * w);
      if (erasedMark[i]) pointCount--; else keep.push(a[k], a[k + 1], a[k + 2], a[k + 3], a[k + 4]);
    }
    if (keep.length !== a.length) list[n] = new Float32Array(keep);
  }
  for (const i of idx) erasedMark[i] = 0;
  if (tell) CH.postMessage({ type: 'erase', group, w, h, idx });
}

// The visitor's eraser: removes only their own lines under it
const eraserCv = document.createElement('canvas');
function eraseMarks(st, marks) {
  const b = boxOf(marksBounds(marks));
  if (!b || !committed) return;
  ensureOwner();
  const w = padRaster.width, h = padRaster.height;
  if (eraserCv.width !== w || eraserCv.height !== h) { eraserCv.width = w; eraserCv.height = h; }
  const g = eraserCv.getContext('2d', { willReadFrequently: true });
  g.clearRect(b.x0, b.y0, b.bw, b.bh);
  paintMarks(g, 1, marks);
  const d = g.getImageData(b.x0, b.y0, b.bw, b.bh).data;
  const idx = [];
  for (let y = b.y0; y < b.y1; y++) {
    for (let x = b.x0, j = (y - b.y0) * b.bw * 4 + 3; x < b.x1; x++, j += 4) {
      const i = y * w + x;
      if (d[j] > 20 && owner[i] === st.own) idx.push(i);
    }
  }
  if (idx.length) erasePixels(Int32Array.from(idx), st.group, true);
}

// The visitor's Clear: all their lines in that shape drift away
function clearVisitor(vid, shape) {
  const own = ownerIds.get(`${vid}|${shape}`), group = visitorGroup(vid, shape);
  for (const [sid, st] of phoneStrokes) if (st.own === own) phoneStrokes.delete(sid);
  if (own && owner) {
    const idx = [];
    for (let i = 0; i < owner.length; i++) if (owner[i] === own) idx.push(i);
    erasePixels(Int32Array.from(idx), group, false);
  }
  visitorChunks.delete(group);
  CH.postMessage({ type: 'release', group });
}

// ---------- The drawing pad as the wall (with mapped shapes) ----------
// With "My shapes", the pad is shown as a mirror of the projector screen: each shape sits where it's
// mapped, skewed the same way, so it's clear which box is which. You draw straight on the skewed
// shapes; a stroke goes through the corners of the shape it starts in, like drawing on the projection.
var wallViewReady = false;
var wallPen = null;   // { h, part } while drawing on the wall view
const wallView = document.createElement('div');
wallView.className = 'wall-view';
wallView.hidden = true;
$('padStage').append(wallView);
const wallTiles = new Map(); // shape id -> { cv, cx, label }
let wallRaf = 0;

const wallOn = () => isPad() && S.source !== 'photos' && !!building && S.outlineOn && S.outlineSrc === 'shapes';

function updateWallView() {
  const on = wallOn();
  wallView.hidden = !on;
  pad.style.display = on ? 'none' : '';
  if (on && !wallRaf) wallRaf = setInterval(wallFrame, 33); // a timer, so it keeps up even when this window isn't in front
  if (!on && wallRaf) { clearInterval(wallRaf); wallRaf = 0; }
  if (on) wallFrame();
}

function wallSize() {
  const stage = $('padStage');
  const maxW = Math.max(200, stage.clientWidth - 28), maxH = Math.max(200, window.innerHeight * 0.7);
  let w = maxW, h = w / screenAspect();
  if (h > maxH) { h = maxH; w = h * screenAspect(); }
  return { w: Math.round(w), h: Math.round(h) };
}

function wallFrame() {
  if (!wallOn()) { updateWallView(); return; }
  const { w: W, h: H } = wallSize();
  if (wallView.style.width !== `${W}px` || wallView.style.height !== `${H}px`) {
    wallView.style.width = `${W}px`; wallView.style.height = `${H}px`;
  }
  const parts = mapParts().parts.filter((p) => p.quad);
  for (const [id, t] of wallTiles) if (!parts.some((p) => p.id === id)) { t.cv.remove(); t.label.remove(); wallTiles.delete(id); }
  parts.forEach((p) => {
    const i = S.shapes.findIndex((x) => x.id === p.id);
    let t = wallTiles.get(p.id);
    if (!t) {
      const cv = document.createElement('canvas');
      const label = document.createElement('span');
      label.className = 'wall-label';
      wallView.append(cv, label);
      t = { cv, cx: cv.getContext('2d'), label, tf: '' };
      wallTiles.set(p.id, t);
    }
    // The shape's piece of the pad, at about the size it's shown (sharp, but no bigger than needed)
    const q = p.quad.map(([a, b]) => [a * W, b * H]);
    const sx = p.x * pad.width, sy = p.y * pad.height, sw = Math.max(1, p.w * pad.width), sh = Math.max(1, p.h * pad.height);
    const shown = Math.max(Math.hypot(q[1][0] - q[0][0], q[1][1] - q[0][1]), Math.hypot(q[2][0] - q[3][0], q[2][1] - q[3][1]));
    const k = Math.min(1, (shown * (window.devicePixelRatio || 1) * 1.2) / sw);
    const cw = Math.max(1, Math.round(sw * k)), ch = Math.max(1, Math.round(sh * k));
    const col = shapeColor(Math.max(0, i));
    const key = `${padVersion}|${cw}x${ch}|${col}`;
    if (t.cv.width !== cw || t.cv.height !== ch) {
      t.cv.width = cw; t.cv.height = ch;
      t.cv.style.width = `${cw}px`; t.cv.style.height = `${ch}px`;
      t.tf = '';
    }
    if (t.key !== key) {
      t.key = key;
      const c = t.cx;
      c.fillStyle = '#f3f0e8';
      c.fillRect(0, 0, cw, ch);
      c.drawImage(pad, sx, sy, sw, sh, 0, 0, cw, ch);
      c.strokeStyle = col;
      c.lineWidth = Math.max(2, cw / 120);
      c.strokeRect(c.lineWidth / 2, c.lineWidth / 2, cw - c.lineWidth, ch - c.lineWidth);
    }
    // Warp it onto the shape's corners
    const h = solveHomography([[0, 0], [cw, 0], [cw, ch], [0, ch]], q);
    if (h) {
      const tf = `matrix3d(${h[0]},${h[3]},0,${h[6]},${h[1]},${h[4]},0,${h[7]},0,0,1,0,${h[2]},${h[5]},0,1)`;
      if (tf !== t.tf) { t.cv.style.transform = tf; t.tf = tf; }
    }
    const cx = q.reduce((a, v) => a + v[0], 0) / 4, cy = Math.min(...q.map((v) => v[1]));
    t.label.textContent = p.name || `Shape ${i + 1}`;
    t.label.style.color = col;
    t.label.style.left = `${cx}px`;
    t.label.style.top = `${cy}px`;
  });
}

function wallInQuad(q, u, v) {
  let inside = false;
  for (let a = 0, b = 3; a < 4; b = a++) {
    const [xa, ya] = q[a], [xb, yb] = q[b];
    if ((ya > v) !== (yb > v) && u < ((xb - xa) * (v - ya)) / (yb - ya) + xa) inside = !inside;
  }
  return inside;
}
// The shape under the pointer, with the mapping from the wall view onto its piece of the pad
function wallPartAt(e) {
  const r = wallView.getBoundingClientRect();
  const u = (e.clientX - r.left) / r.width, v = (e.clientY - r.top) / r.height;
  const parts = mapParts().parts.filter((p) => p.quad);
  for (let k = parts.length - 1; k >= 0; k--) {
    const p = parts[k];
    if (!wallInQuad(p.quad, u, v)) continue;
    const X = padRaster.width, Y = padRaster.height;
    const h = solveHomography(p.quad.map(([a, b]) => [a * r.width, b * r.height]),
      [[p.x * X, p.y * Y], [(p.x + p.w) * X, p.y * Y], [(p.x + p.w) * X, (p.y + p.h) * Y], [p.x * X, (p.y + p.h) * Y]]);
    if (h) return { h, part: p };
  }
  return null;
}
function wallPos(e) {
  const r = wallView.getBoundingClientRect();
  const x = e.clientX - r.left, y = e.clientY - r.top, h = wallPen.h;
  const d = h[6] * x + h[7] * y + 1;
  return [(h[0] * x + h[1] * y + h[2]) / d, (h[3] * x + h[4] * y + h[5]) / d];
}
wallView.addEventListener('pointerdown', padDown);
wallView.addEventListener('pointermove', padMove);
['pointerup', 'pointercancel'].forEach((t) => wallView.addEventListener(t, padUp));
wallViewReady = true;
updateWallView();

// ---------- Paper sheets with template boxes (camera) ----------
// Visitors draw on a printed sheet that shows every mapped box, laid out as on the wall. When a
// finished sheet is placed under the camera and nothing has moved for a moment, the whole sheet is
// read at once: the ink inside each box goes to the same box on the wall, all in one random colour.
// The sheet must then be taken away before the next one is read. After the 5th sheet the wall
// clears itself (Each drawing's glow, and drawings taking turns, happen in the output window).
const SHEET_COLORS = ['#ff4d6d', '#ff8a3d', '#ffd23f', '#4dff88', '#3dd6ff', '#5b7cff', '#b45bff', '#ff5bd1', '#7affe4', '#c6ff3d'];
const SHEETS_PER_ROUND = 5;
// With the stamp, each stamped square is one submission: the wall clears after as many squares as 5 full sheets
const stampMode = () => sheetMode() && S.sheetTrigger === 'stamp';
const roundSize = () => (stampMode() ? SHEETS_PER_ROUND * Math.max(1, sheetLayout().boxes.length) : SHEETS_PER_ROUND); // 20 squares or prints with four boxes
const unitWord = (n) => (stampMode() ? (n === 1 ? 'square' : 'squares') : n === 1 ? 'sheet' : 'sheets');
const SHEET_SPREAD = [[0, 0], [0.6, 0.2], [-0.2, 0.6]]; // particles per ink pixel, offsets in sheet pixels
const sheet = { state: 'empty', since: 0, count: 0, n: 0, clearTimer: 0, goneSince: 0, baseline: 0, lastColor: -1 };
const sheetChunks = new Map(); // group -> { pts, box, rect } (for output windows opened later)

function setSheetStatus(t) { const el = $('sheetStatus'); if (el && el.textContent !== t) el.textContent = t; }
const sheetWaitingForRemoval = () => S.sheetTrigger === 'auto' && sheet.state === 'taken';
const sheetByButton = () => S.sheetTrigger !== 'auto';

function sheetModeChanged() {
  updateSourceFields();
  if (!sheetMode()) return;
  if (!S.outlineOn || S.outlineSrc !== 'shapes') {
    S.outlineOn = true;
    S.outlineSrc = 'shapes';
    save();
    document.querySelector('[data-key="outlineOn"]').checked = true;
    document.querySelector('[data-key="outlineSrc"]').value = 'shapes';
    buildOutline();
    updateSourceFields();
  }
  sheet.state = 'empty'; sheet.since = 0;
  setSheetStatus(stampMode() ? (sheet.count ? `${sheet.count} of ${roundSize()} squares on the wall. Stamp the next one.` : 'Hold the stamp on a square.') : sheet.count ? `${sheet.count} of ${SHEETS_PER_ROUND} sheets on the wall. Place the next sheet.` : 'Waiting for a sheet.');
}

// Where each box sits on the sheet: its place on the wall, straightened, fitted to the paper.
// Returns { landscape, boxes: [{ id, name, x, y, w, h }] } in fractions of the sheet.
function sheetLayout() {
  const list = S.shapes.filter((sh) => sh.quad);
  if (!list.length) return { landscape: true, boxes: [] };
  const SW = screenSize.w, SH = screenSize.h;
  const bb = list.map((sh) => {
    const xs = sh.quad.map((c) => c[0] * SW), ys = sh.quad.map((c) => c[1] * SH);
    return { sh, x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
  });
  const U = { x0: Math.min(...bb.map((b) => b.x0)), x1: Math.max(...bb.map((b) => b.x1)), y0: Math.min(...bb.map((b) => b.y0)), y1: Math.max(...bb.map((b) => b.y1)) };
  const Uw = Math.max(1, U.x1 - U.x0), Uh = Math.max(1, U.y1 - U.y0);
  const ratio = PAPER_RATIO[S.paper] || 1.4142;
  const landscape = Uw >= Uh;
  const A = landscape ? ratio : 1 / ratio; // sheet width, with its height = 1
  const m = 0.08;
  const k = Math.min((A * (1 - 2 * m)) / Uw, (1 - 2 * m) / Uh);
  const ox = (A - Uw * k) / 2, oy = (1 - Uh * k) / 2;
  const boxes = bb.map(({ sh, x0, x1, y0, y1 }) => {
    const cx = ox + ((x0 + x1) / 2 - U.x0) * k, cy = oy + ((y0 + y1) / 2 - U.y0) * k;
    // The box keeps the shape's own proportions inside the space its corners take up
    const aw = (x1 - x0) * k * 0.94, ah = (y1 - y0) * k * 0.94;
    let w = aw, h = w / sh.aspect;
    if (h > ah) { h = ah; w = h * sh.aspect; }
    return { id: sh.id, name: sh.name, x: (cx - w / 2) / A, y: cy - h / 2, w: w / A, h };
  });
  return { landscape, boxes };
}

function sheetTick(now, inkCount) {
  if (stampMode()) { stampTick(now, inkCount); return; }
  if (sheetByButton()) {
    // Read only when Submit is pressed; meanwhile just say whether a sheet is ready
    if (now - (sheet.hintAt || 0) > 400) {
      sheet.hintAt = now;
      if (sheet.justSent && now - sheet.justSent < 4000) return; // keep "Sheet n is up" showing for a moment
      const framed = corners && (paperSeen || paperMode === 'locked'); // your own frame counts as "the sheet is here"
      setSheetStatus(!framed ? 'Place a sheet under the camera.' : inkCount > 30 ? 'Sheet ready. Press Submit (or Enter).' : "There's no drawing in the frame yet.");
    }
    return;
  }
  if (sheet.state === 'taken') {
    // Wait for the sheet to be taken away (or to go blank) before reading another
    const gone = !paperSeen || inkCount < Math.max(40, sheet.baseline * 0.15);
    if (gone) {
      if (!sheet.goneSince) sheet.goneSince = now;
      else if (now - sheet.goneSince > 600) {
        sheet.state = 'empty';
        lastDrawnBoxes = null;
        setSheetStatus(`${sheet.count} of ${SHEETS_PER_ROUND} sheets on the wall. Place the next sheet.`);
      }
    } else sheet.goneSince = 0;
    return;
  }
  if (!corners || !paperSeen || !inkBuf) { sheet.state = 'empty'; return; }
  // Read it once the paper has stopped moving and no hand is over it
  const still = stillnessMap();
  let calm = true;
  for (let b = 0; b < still.length; b++) if (!still[b]) { calm = false; break; }
  const settled = (paperMode === 'locked' || (stableSince && now - stableSince > 500)) && calm && inkCount > 30;
  if (!settled) { if (sheet.state === 'settling') setSheetStatus('Hold still…'); sheet.state = 'empty'; return; }
  if (sheet.state !== 'settling') { sheet.state = 'settling'; sheet.since = now; setSheetStatus('Sheet found. Reading it…'); return; }
  if (now - sheet.since > 700) captureSheet(inkCount);
}

function captureSheet(inkCount, stampAt = null) {
  const { boxes } = sheetLayout();
  const parts = new Map(mapParts().parts.map((p) => [p.id, p]));
  const mask = inkBuf.mask;
  const per = new Map();
  // Boxes drawn by hand on the sheet? Then they're used instead of the printed template's positions.
  const drawn = S.sheetBoxMode === 'mark' ? markedBoxes(boxes) : findDrawnBoxes(mask, rw, rh, boxes);
  // Stamped: only the square the stamp was pressed on goes up
  const only = stampAt ? stampedBoxId(stampAt, drawn, boxes) : null;
  if (stampAt && !only) { setSheetStatus("The stamp wasn't on any of the squares. Press it inside one."); return; }
  // One random colour for the whole sheet (never the same as the last one)
  let ci;
  do { ci = Math.floor(Math.random() * SHEET_COLORS.length); } while (ci === sheet.lastColor && SHEET_COLORS.length > 1);
  sheet.lastColor = ci;
  const hex = SHEET_COLORS[ci];
  const R = parseInt(hex.slice(1, 3), 16), G = parseInt(hex.slice(3, 5), 16), B = parseInt(hex.slice(5, 7), 16);
  const inset = 0.02; // skip the box's own printed edge
  let total = 0;
  // Brush textures: also keep each ink pixel's place in its box (0..1), to redraw as textured strokes
  const tex = S.sheetTexture ? new Map() : null;
  const keepUnit = (id, u, v) => { if (!tex.has(id)) tex.set(id, []); tex.get(id).push(u, v); };
  if (drawn) {
    // Ink inside each drawn box (not its outline), placed through the box's four corners
    for (let y = 0; y < rh; y++) {
      for (let x = 0; x < rw; x++) {
        const i = y * rw + x;
        if (!mask[i] || drawn.depth[i] <= drawn.edge) continue;
        const b = drawn.byLabel.get(drawn.label[i]);
        if (!b || (only && b.id !== only)) continue;
        const p = parts.get(b.id);
        if (!p) continue;
        const h = b.h;
        if (!per.has(b.id)) per.set(b.id, []);
        const out = per.get(b.id);
        if (tex) {
          const X = x + 0.5, Y = y + 0.5, dd = h[6] * X + h[7] * Y + 1;
          keepUnit(b.id, Math.min(1, Math.max(0, (h[0] * X + h[1] * Y + h[2]) / dd)), Math.min(1, Math.max(0, (h[3] * X + h[4] * Y + h[5]) / dd)));
        }
        // Three particles per ink pixel, a little apart: fuller, brighter lines (pencil is thin)
        for (const [ox, oy] of SHEET_SPREAD) {
          const X = x + 0.5 + ox, Y = y + 0.5 + oy, dd = h[6] * X + h[7] * Y + 1;
          const tu = Math.min(1, Math.max(0, (h[0] * X + h[1] * Y + h[2]) / dd)), tv = Math.min(1, Math.max(0, (h[3] * X + h[4] * Y + h[5]) / dd));
          out.push(p.x + tu * p.w, p.y + tv * p.h, R, G, B);
        }
        total++;
      }
    }
  }
  for (let y = 0; y < rh && !drawn; y++) {
    const v = (y + 0.5) / rh;
    for (let x = 0; x < rw; x++) {
      const i = y * rw + x;
      if (!mask[i]) continue;
      const u = (x + 0.5) / rw;
      for (const b of boxes) {
        if (only && b.id !== only) continue;
        const tu = (u - b.x) / b.w, tv = (v - b.y) / b.h;
        if (tu < inset || tu > 1 - inset || tv < inset || tv > 1 - inset) continue;
        const p = parts.get(b.id);
        if (!p) break;
        if (!per.has(b.id)) per.set(b.id, []);
        const out = per.get(b.id);
        if (tex) keepUnit(b.id, tu, tv);
        for (const [ox, oy] of SHEET_SPREAD) {
          const su = (u + ox / rw - b.x) / b.w, sv = (v + oy / rh - b.y) / b.h;
          out.push(p.x + Math.min(1, Math.max(0, su)) * p.w, p.y + Math.min(1, Math.max(0, sv)) * p.h, R, G, B);
        }
        total++;
        break;
      }
    }
  }
  if (tex && total >= 20) {
    for (const [id, unit] of tex) {
      const p = parts.get(id), sh = S.shapes.find((x) => x.id === id);
      if (!p) continue;
      const { pts } = texturize(unit, (sh && sh.aspect) || p.w / p.h || 1, hex);
      const list = [];
      for (let k = 0; k < pts.length; k += 5) list.push(p.x + pts[k] * p.w, p.y + pts[k + 1] * p.h, pts[k + 2], pts[k + 3], pts[k + 4]);
      if (list.length) per.set(id, list);
    }
  }
  sheet.state = sheetByButton() ? 'empty' : 'taken'; sheet.goneSince = 0; sheet.baseline = inkCount;
  sheet.justSent = performance.now();
  // Reading automatically: let go of this sheet's outline so the next sheet is found fresh. With Submit,
  // keep it: the camera and paper usually stay put between submissions.
  if (!sheetByButton() && autoLocked) { paperMode = 'auto'; autoLocked = false; stableSince = 0; candidate = null; }
  lastDrawnBoxes = drawn ? drawn.boxes : null;
  if (total < 20) {
    sheet.justSent = performance.now();
    const again = sheetByButton() ? '' : ' Take the sheet away and try another.';
    if (only) setSheetStatus(`Nothing drawn in ${boxName(only)} yet. Draw in it, then stamp it again.`);
    else setSheetStatus(drawn ? `Found ${drawn.boxes.length} box${drawn.boxes.length === 1 ? '' : 'es'}, but nothing drawn inside them.${again}` : `Nothing drawn inside the boxes.${again}`);
    return;
  }
  const found = !drawn ? '' : S.sheetBoxMode === 'mark' ? ` Read through your ${drawn.boxes.length} marked box${drawn.boxes.length === 1 ? '' : 'es'}.` : ` Found ${drawn.boxes.length} of ${boxes.length} drawn boxes.`;
  const next = only ? 'Stamp the next square.' : sheetByButton() ? 'Place the next sheet and press Submit.' : 'Take the sheet away for the next one.';
  // The 5th sheet already had its time: clear the wall before this one goes up
  if (sheet.clearTimer) doClear(true);
  sheet.n++;
  sheet.count++;
  const head = only ? `${boxName(only)} is up (${sheet.count} of ${roundSize()} squares).`
    : `Sheet ${sheet.count} of ${SHEETS_PER_ROUND} is up.${found}`;
  const room = Math.max(0, MAX_POINTS - pointCount);
  for (const [id, list] of per) {
    const p = parts.get(id);
    let arr = new Float32Array(list);
    if (arr.length / 5 > room) arr = arr.slice(0, Math.floor(room) * 5);
    if (!arr.length) continue;
    const group = `sheet:${sheet.n}:${id}`;
    const rect = { x: p.x, y: p.y, w: p.w, h: p.h };
    sheetChunks.set(group, { pts: arr, box: id, rect });
    pointCount += arr.length / 5;
    CH.postMessage({ type: 'sheet', group, box: id, rect });
    CH.postMessage({ type: 'add', aspect: rw / rh, res: Math.max(rw, rh), pts: arr, group });
  }
  stampSound.printed(); // the peel and a bit of magic, as it shows up on the wall
  if (sheet.count >= roundSize()) {
    sheet.clearTimer = setTimeout(() => { sheet.clearTimer = 0; doClear(true); }, S.sheetClearAfter * 1000);
    setSheetStatus(`${head} The wall clears in ${S.sheetClearAfter} s. ${next}`);
  } else {
    setSheetStatus(`${head} ${next}`);
  }
}

// ---------- Boxes drawn by hand ----------
// Finds boxes drawn in marker on a blank sheet: closed outlines big enough to be a box. Everything the
// outside of the sheet can't reach (the box line, its inside and the drawing in it) is one blob per box.
// Each blob's four corners map it onto its wall box, and how deep a pixel is inside the blob tells the
// box's own outline (near the edge) apart from the drawing (further in).
// Drawn boxes are matched to wall boxes by where they sit on the sheet. Returns null when none are found.
let lastDrawnBoxes = null; // [{ quad, name }] shown on the operator's paper view
function findDrawnBoxes(mask, w, h, layout) {
  const n = w * h;
  // 1. Close small gaps in hand-drawn lines (4 px each way)
  const R = 4, tmp = new Uint8Array(n), dil = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    let run = -1e9;
    for (let x = 0; x < w + R; x++) {
      if (x < w && mask[y * w + x]) run = x;
      const tx = x - R;
      if (tx >= 0 && tx < w && x - run <= 2 * R) tmp[y * w + tx] = 1;
    }
  }
  for (let x = 0; x < w; x++) {
    let run = -1e9;
    for (let y = 0; y < h + R; y++) {
      if (y < h && tmp[y * w + x]) run = y;
      const ty = y - R;
      if (ty >= 0 && ty < h && y - run <= 2 * R) dil[ty * w + x] = 1;
    }
  }
  // 2. Flood the outside in from the sheet's edges
  const outside = new Uint8Array(n), queue = new Int32Array(n);
  let qh = 0, qt = 0;
  const seed = (i) => { if (!dil[i] && !outside[i]) { outside[i] = 1; queue[qt++] = i; } };
  for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1); }
  while (qh < qt) {
    const i = queue[qh++], x = i % w;
    if (x > 0) seed(i - 1);
    if (x < w - 1) seed(i + 1);
    if (i >= w) seed(i - w);
    if (i < n - w) seed(i + w);
  }
  // 3. Blobs of what the outside couldn't reach
  const label = new Int32Array(n);
  const blobs = [];
  for (let s0 = 0; s0 < n; s0++) {
    if (outside[s0] || label[s0]) continue;
    const id = blobs.length + 1;
    const b = { id, area: 0, sx: 0, sy: 0, x0: w, y0: h, x1: 0, y1: 0, tl: [0, 0, 1e9], tr: [0, 0, -1e9], br: [0, 0, -1e9], bl: [0, 0, 1e9] };
    qh = qt = 0;
    label[s0] = id; queue[qt++] = s0;
    while (qh < qt) {
      const i = queue[qh++], x = i % w, y = (i / w) | 0;
      b.area++; b.sx += x; b.sy += y;
      if (x < b.x0) b.x0 = x; if (x > b.x1) b.x1 = x; if (y < b.y0) b.y0 = y; if (y > b.y1) b.y1 = y;
      if (x + y < b.tl[2]) b.tl = [x, y, x + y];
      if (x - y > b.tr[2]) b.tr = [x, y, x - y];
      if (x + y > b.br[2]) b.br = [x, y, x + y];
      if (x - y < b.bl[2]) b.bl = [x, y, x - y];
      const nb = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1];
      for (const j of nb) if (j >= 0 && !outside[j] && !label[j]) { label[j] = id; queue[qt++] = j; }
    }
    blobs.push(b);
  }
  // Big enough to be a box, and box-like (fills most of its bounding box)
  const boxes = blobs.filter((b) => {
    const bw = b.x1 - b.x0 + 1, bh = b.y1 - b.y0 + 1;
    return b.area > n * 0.012 && bw > w * 0.06 && bh > h * 0.06 && b.area / (bw * bh) > 0.6;
  }).sort((a, b) => b.area - a.area).slice(0, layout ? Math.max(1, layout.length) : 12);
  // Just the boxes found, for combining with other finds (see placeBoxesForMe)
  if (!layout) return boxes.map((b) => ({ quad: [b.tl, b.tr, b.br, b.bl].map(([x, y]) => [x, y]), cx: b.sx / b.area, cy: b.sy / b.area, area: b.area }));
  if (!boxes.length || !layout.length) return null;
  // 4. Match drawn boxes to wall boxes by position (each set scaled to its own extent)
  const norm = (pts) => {
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const ax = Math.min(...xs), bx = Math.max(...xs), ay = Math.min(...ys), by = Math.max(...ys);
    return pts.map(([x, y]) => [bx - ax > 1e-6 ? (x - ax) / (bx - ax) : 0.5, by - ay > 1e-6 ? (y - ay) / (by - ay) : 0.5]);
  };
  // With every box found, compare the two arrangements (scaled to their own extent); with only some
  // found, that's unreliable, so compare where they sit on the sheet instead
  const all = boxes.length === layout.length;
  const dRaw = boxes.map((b) => [b.sx / b.area / w, b.sy / b.area / h]), wRaw = layout.map((L) => [L.x + L.w / 2, L.y + L.h / 2]);
  const dc = all ? norm(dRaw) : dRaw, wc = all ? norm(wRaw) : wRaw;
  const pairs = [];
  dc.forEach((a, i) => wc.forEach((c, j) => pairs.push([Math.hypot(a[0] - c[0], a[1] - c[1]), i, j])));
  pairs.sort((a, b) => a[0] - b[0]);
  const usedD = new Set(), usedW = new Set(), byLabel = new Map(), found = [];
  for (const [, i, j] of pairs) {
    if (usedD.has(i) || usedW.has(j)) continue;
    usedD.add(i); usedW.add(j);
    const b = boxes[i];
    const quad = [b.tl, b.tr, b.br, b.bl].map(([x, y]) => [x, y]);
    const hm = solveHomography(quad, [[0, 0], [1, 0], [1, 1], [0, 1]]);
    if (!hm) continue;
    byLabel.set(b.id, { id: layout[j].id, h: hm });
    found.push({ quad, name: layout[j].name });
  }
  if (!found.length) return null;
  // 5. How deep each pixel is inside its blob (2-pass chamfer distance): the box's outline sits near
  // the blob's edge, the drawing further in
  const depth = new Float32Array(n);
  for (let i = 0; i < n; i++) depth[i] = outside[i] ? 0 : 1e6;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (!depth[i]) continue;
    let d = depth[i];
    if (x > 0) d = Math.min(d, depth[i - 1] + 1);
    if (y > 0) d = Math.min(d, depth[i - w] + 1);
    if (x > 0 && y > 0) d = Math.min(d, depth[i - w - 1] + 1.414);
    if (x < w - 1 && y > 0) d = Math.min(d, depth[i - w + 1] + 1.414);
    depth[i] = d;
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x;
    if (!depth[i]) continue;
    let d = depth[i];
    if (x < w - 1) d = Math.min(d, depth[i + 1] + 1);
    if (y < h - 1) d = Math.min(d, depth[i + w] + 1);
    if (x < w - 1 && y < h - 1) d = Math.min(d, depth[i + w + 1] + 1.414);
    if (x > 0 && y < h - 1) d = Math.min(d, depth[i + w - 1] + 1.414);
    depth[i] = d;
  }
  // The outline's thickness: how deep its ink goes in at the middle of each box's left edge
  let edge = 4;
  for (const b of boxes) {
    const y = Math.round((b.y0 + b.y1) / 2);
    let x = b.x0;
    while (x < b.x1 && !mask[y * w + x]) x++;
    let t = 0;
    while (x + t < b.x1 && mask[y * w + x + t]) t++;
    edge = Math.max(edge, t + R + 3);
  }
  edge = Math.min(edge, Math.round(Math.min(w, h) * 0.04));
  return { label, depth, edge, byLabel, boxes: found };
}


// ---------- Sticky notes as boxes ----------
// Coloured sticky notes (any colour) on the sheet are found by colour: anything clearly more colourful
// than the paper, in the paper's own light. A note-sized, note-shaped patch is a box, and its four
// corners are its border. Hands are colourful too but aren't box-shaped, so they're left out.
function findStickyNotes(img, w, h) {
  const d = img.data, n = w * h;
  const cr = new Float32Array(n), cg = new Float32Array(n), sat = new Float32Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const r = d[j], g = d[j + 1], b = d[j + 2], sum = r + g + b + 1, mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    cr[i] = r / sum; cg[i] = g / sum; sat[i] = mx ? (mx - mn) / mx : 0;
  }
  // The paper's colour: the middle value of the plain, colourless parts (paper, table); notes can cover
  // most of the view, so they mustn't count
  const med = (a, keep) => { const t = []; for (let i = 0; i < n; i += 7) if (!keep || keep(i)) t.push(a[i]); t.sort((x, y) => x - y); return t.length ? t[t.length >> 1] : 0; };
  let plain = 0;
  for (let i = 0; i < n; i += 7) if (sat[i] < 0.22) plain++;
  const keep = plain > n / 7 * 0.05 ? (i) => sat[i] < 0.22 : null;
  const pr = med(cr, keep), pg = med(cg, keep), ps = med(sat, keep);
  const m = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (sat[i] > ps + 0.15 && Math.hypot(cr[i] - pr, cg[i] - pg) > 0.035) m[i] = 1; // pale notes (cream, pastel yellow) count too
  // Close the gaps left by pencil lines drawn on the note (dilate, then erode, 3 px)
  const pass = (src, R, val) => {
    const t = new Uint8Array(n), o = new Uint8Array(n);
    for (let y = 0; y < h; y++) {
      let c = 0;
      for (let x = -R; x < w; x++) {
        const a = x + R, z = x - R - 1;
        if (a < w && src[y * w + a] === val) c++;
        if (z >= 0 && src[y * w + z] === val) c--;
        if (x >= 0) t[y * w + x] = c > 0 ? val : 1 - val;
      }
    }
    for (let x = 0; x < w; x++) {
      let c = 0;
      for (let y = -R; y < h; y++) {
        const a = y + R, z = y - R - 1;
        if (a < h && t[a * w + x] === val) c++;
        if (z >= 0 && t[z * w + x] === val) c--;
        if (y >= 0) o[y * w + x] = c > 0 ? val : 1 - val;
      }
    }
    return o;
  };
  const solid = pass(pass(m, 3, 1), 3, 0);
  const lab = new Int32Array(n), q = new Int32Array(n), out = [];
  let id = 0;
  // Each note grows only through its own colour: a shadow or a neighbouring note of another colour can't
  // join two notes into one (notes laid close together used to merge). Gaps filled in above (pencil lines)
  // still join, as long as the colour on the far side matches.
  // (a small step from the neighbour, so shading across a curled note is fine, and not too far from where it started)
  const same = (i, j, sr, sg) => !m[j] || ((!m[i] || Math.hypot(cr[j] - cr[i], cg[j] - cg[i]) < 0.03) && Math.hypot(cr[j] - sr, cg[j] - sg) < 0.075);
  for (let s0 = 0; s0 < n; s0++) {
    if (!solid[s0] || lab[s0] || !m[s0]) continue;
    // the note's colour: the average around where it starts
    let sr = 0, sg = 0, sn = 0;
    const x0s = s0 % w, y0s = (s0 / w) | 0;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const xx = x0s + dx, yy = y0s + dy;
      if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      const j = yy * w + xx;
      if (m[j]) { sr += cr[j]; sg += cg[j]; sn++; }
    }
    sr /= sn; sg /= sn;
    lab[s0] = ++id;
    let qh = 0, qt = 0;
    q[qt++] = s0;
    const b = { area: 0, sx: 0, sy: 0, x0: w, y0: h, x1: 0, y1: 0, tl: [0, 0, 1e9], tr: [0, 0, -1e9], br: [0, 0, -1e9], bl: [0, 0, 1e9] };
    while (qh < qt) {
      const i = q[qh++], x = i % w, y = (i / w) | 0;
      b.area++; b.sx += x; b.sy += y;
      if (x < b.x0) b.x0 = x; if (x > b.x1) b.x1 = x; if (y < b.y0) b.y0 = y; if (y > b.y1) b.y1 = y;
      if (x + y < b.tl[2]) b.tl = [x, y, x + y];
      if (x - y > b.tr[2]) b.tr = [x, y, x - y];
      if (x + y > b.br[2]) b.br = [x, y, x + y];
      if (x - y < b.bl[2]) b.bl = [x, y, x - y];
      if (x > 0 && solid[i - 1] && !lab[i - 1] && same(i, i - 1, sr, sg)) { lab[i - 1] = id; q[qt++] = i - 1; }
      if (x < w - 1 && solid[i + 1] && !lab[i + 1] && same(i, i + 1, sr, sg)) { lab[i + 1] = id; q[qt++] = i + 1; }
      if (y > 0 && solid[i - w] && !lab[i - w] && same(i, i - w, sr, sg)) { lab[i - w] = id; q[qt++] = i - w; }
      if (y < h - 1 && solid[i + w] && !lab[i + w] && same(i, i + w, sr, sg)) { lab[i + w] = id; q[qt++] = i + w; }
    }
    const bw = b.x1 - b.x0 + 1, bh = b.y1 - b.y0 + 1;
    // how much of its own four-cornered outline it fills (a tilted note doesn't fill its upright box)
    const qd = [b.tl, b.tr, b.br, b.bl];
    let qa = 0;
    for (let k = 0; k < 4; k++) { const [x1, y1] = qd[k], [x2, y2] = qd[(k + 1) % 4]; qa += x1 * y2 - x2 * y1; }
    qa = Math.abs(qa) / 2;
    if (b.area < n * 0.012 || b.area > n * 0.3 || b.area / Math.max(1, qa) < 0.82 || b.area / (bw * bh) < 0.6 || bw > bh * 3 || bh > bw * 3) continue;
    // Running off the picture and big: the table or a sleeve (a note cut off at the edge still counts)
    if ((b.x0 <= 1 || b.y0 <= 1 || b.x1 >= w - 2 || b.y1 >= h - 2) && b.area > n * 0.12) continue;
    out.push({ quad: [b.tl, b.tr, b.br, b.bl].map(([x, y]) => [x, y]), cx: b.sx / b.area, cy: b.sy / b.area, area: b.area, bbox: [b.x0, b.y0, b.x1, b.y1] });
  }
  return out;
}

// Match found boxes (quads in sheet pixels) to the wall boxes by how they're arranged
function matchToLayout(cands, layout) {
  if (!cands.length || !layout.length) return [];
  const norm = (pts) => {
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const ax = Math.min(...xs), bx = Math.max(...xs), ay = Math.min(...ys), by = Math.max(...ys);
    return pts.map(([x, y]) => [bx - ax > 1e-6 ? (x - ax) / (bx - ax) : 0.5, by - ay > 1e-6 ? (y - ay) / (by - ay) : 0.5]);
  };
  const all = cands.length === layout.length && cands.length > 1;
  const dRaw = cands.map((c) => [c.cx / rw, c.cy / rh]), wRaw = layout.map((L) => [L.x + L.w / 2, L.y + L.h / 2]);
  const dc = all ? norm(dRaw) : dRaw, wc = all ? norm(wRaw) : wRaw;
  const pairs = [];
  dc.forEach((a, i) => wc.forEach((c, j) => pairs.push([Math.hypot(a[0] - c[0], a[1] - c[1]), i, j])));
  pairs.sort((a, b) => a[0] - b[0]);
  const usedD = new Set(), usedW = new Set(), out = [];
  for (const [, i, j] of pairs) {
    if (usedD.has(i) || usedW.has(j)) continue;
    usedD.add(i); usedW.add(j);
    out.push({ id: layout[j].id, name: layout[j].name, quad: cands[i].quad, note: !!cands[i].note });
  }
  return out;
}

// Place them for me: sticky notes and drawn boxes on the sheet, matched to the wall boxes. Wall boxes
// nothing was found for keep where they were.
function placeBoxesForMe() {
  if (!rw || !inkBuf || !rect) return null;
  const { boxes } = sheetLayout();
  const notes = findStickyNotes(rect, rw, rh).map((c) => ({ ...c, note: true }));
  const inNote = (c) => notes.some((nt) => c.cx >= nt.bbox[0] && c.cx <= nt.bbox[2] && c.cy >= nt.bbox[1] && c.cy <= nt.bbox[3]);
  // Drawn boxes: not shapes drawn on a note, and not anything big enough to hold notes or a third of the
  // view (that's the sheet's own edge against the table)
  const holdsNote = (c) => {
    const xs = c.quad.map((q) => q[0]), ys = c.quad.map((q) => q[1]);
    return notes.some((nt) => nt.cx > Math.min(...xs) && nt.cx < Math.max(...xs) && nt.cy > Math.min(...ys) && nt.cy < Math.max(...ys));
  };
  const drawn = (findDrawnBoxes(inkBuf.mask, rw, rh, null) || []).filter((c) => !inNote(c) && !holdsNote(c) && c.area < rw * rh * 0.3);
  const want = boxes.length + (designMode() ? 1 : 0);
  const cands = [...notes, ...drawn].sort((a, b) => b.area - a.area).slice(0, want);
  // With five boxes on the sheet, the four that sit like the wall boxes are the wall boxes; the one left over
  // is the stamp's design box
  let matched = matchToLayout(cands, boxes);
  let leftover = null;
  if (designMode() && cands.length > boxes.length) {
    let bestSet = null;
    for (let k = 0; k < cands.length; k++) { // leave each one out in turn; keep the arrangement that fits best
      const rest = cands.filter((_, j) => j !== k), m = matchToLayout(rest, boxes);
      const cost = m.reduce((a, mm) => { const c = rest.find((r) => r.quad === mm.quad), L = boxes.find((b) => b.id === mm.id); return a + Math.hypot(c.cx / rw - (L.x + L.w / 2), c.cy / rh - (L.y + L.h / 2)); }, 0);
      const norm = (() => { const xs = rest.map((r) => r.cx), ys = rest.map((r) => r.cy); return Math.max(1, Math.max(...xs) - Math.min(...xs)) + Math.max(1, Math.max(...ys) - Math.min(...ys)); })();
      if (!bestSet || cost / norm < bestSet.score) bestSet = { score: cost / norm, m, left: cands[k] };
    }
    matched = bestSet.m; leftover = bestSet.left;
  }
  const prev = S.sheetBoxes || {};
  S.sheetBoxes = { ...prev };
  for (const m of matched) S.sheetBoxes[m.id] = m.quad.map(([x, y]) => [x / rw, y / rh]);
  if (leftover) S.sheetBoxes[DESIGN_ID] = leftover.quad.map(([x, y]) => [x / rw, y / rh]);
  save();
  return { notes: matched.filter((m) => m.note).length + (leftover && leftover.note ? 1 : 0), drawn: matched.filter((m) => !m.note).length + (leftover && !leftover.note ? 1 : 0), total: want };
}

// ---------- The stamp ----------
// A stamp with a pink star sticker on top. Pressing it on a square and lifting it sends that one square to
// its wall box. The camera looks for the star (a small pink spot with white around it: the stamp's handle),
// which skin, red stickers and drawings don't match. While the star stays put over a square, that square is
// "pressed"; once the stamp is lifted away and the hand has gone, the square is read without anything on it.
const stamp = { state: 'idle', at: null, since: 0, goneSince: 0, seen: null, box: null, liftedAt: 0, lastSeen: 0, badge: null };
const STAMP_HOLD = 1000;  // ms the stamp stays on a square to count (the ring fills over it)
const STAMP_SETTLE = 350; // ms it must stay put before the ring starts (moving it around doesn't start anything)
// Inking from the design box is quicker: nothing to aim, and it still needs the lift afterwards
const INK_HOLD = 500, INK_SETTLE = 200;
const holdFor = (box) => (box === DESIGN_ID && designMode() ? INK_HOLD : STAMP_HOLD);
const settleFor = (box) => (box === DESIGN_ID && designMode() ? INK_SETTLE : STAMP_SETTLE);
const STAMP_MOVE = 0.035; // how far (of the sheet) it can drift while held; further and it starts again
const boxName = (id) => (id === DESIGN_ID ? 'the design box' : (S.shapes.find((sh) => sh.id === id) || {}).name || 'That square');

// The pink star in the camera frame, as { x, y } camera pixels, or null
// Is this pixel the sticker's colour? (a sticker you taught, or the original pink star)
function stickerPixel(learned, r, g, b) {
  if (learned) return learned.match(r, g, b);
  if (r < 150 || r < g || r < b) return false;
  const mn = Math.min(g, b), s = (r - mn) / r;
  // Pink: red the strongest, a soft saturation, and no orange lean (skin and the paper's shade lean orange)
  return s > 0.25 && s < 0.7 && g - b <= (r - mn) * 0.35;
}

// Find the star: a quick look at every third pixel for the sticker's colour, then a close look (every
// pixel) only around the spots that match. A small, pale sticker needs the detail; the rest of the
// picture doesn't.
function findStampStar(fd) {
  const W = fd.width, H = fd.height, d = fd.data;
  let rx0 = 0, ry0 = 0, rx1 = W - 1, ry1 = H - 1;
  if (corners) { // only around the paper (with a margin)
    const xs = corners.map((c) => c[0] * W), ys = corners.map((c) => c[1] * H);
    const mx = (Math.max(...xs) - Math.min(...xs)) * 0.12, my = (Math.max(...ys) - Math.min(...ys)) * 0.12;
    rx0 = Math.max(0, Math.floor(Math.min(...xs) - mx)); rx1 = Math.min(W - 1, Math.ceil(Math.max(...xs) + mx));
    ry0 = Math.max(0, Math.floor(Math.min(...ys) - my)); ry1 = Math.min(H - 1, Math.ceil(Math.max(...ys) + my));
  }
  const white = frameWhite(fd, rx0, ry0, rx1, ry1);
  const learned = stickerColor(white);
  const C = 3, cw = Math.floor((rx1 - rx0) / C) + 1, ch = Math.floor((ry1 - ry0) / C) + 1, cn = cw * ch;
  if (!coarseBuf || coarseBuf.length < cn) { coarseBuf = new Uint8Array(cn); coarseLab = new Int32Array(cn); }
  const cm = coarseBuf, cl = coarseLab;
  cm.fill(0, 0, cn); cl.fill(0, 0, cn);
  for (let cy = 0; cy < ch; cy++) for (let cx = 0; cx < cw; cx++) {
    const j = ((ry0 + cy * C) * W + rx0 + cx * C) * 4;
    if (stickerPixel(learned, d[j], d[j + 1], d[j + 2])) cm[cy * cw + cx] = 1;
  }
  const wins = [], stack = [];
  let id = 0;
  for (let i0 = 0; i0 < cn; i0++) {
    if (!cm[i0] || cl[i0]) continue;
    cl[i0] = ++id; stack.push(i0);
    let cnt = 0, x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1;
    while (stack.length) {
      const k = stack.pop(), x = k % cw, y = (k / cw) | 0;
      cnt++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { // 8 ways, so a thin star point still joins
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= cw || yy >= ch) continue;
        const q = yy * cw + xx;
        if (cm[q] && !cl[q]) { cl[q] = id; stack.push(q); }
      }
    }
    if (cnt < 2 || cnt > 600) continue; // a speck, or a big patch like a sticky note
    wins.push({ cnt, x0: rx0 + x0 * C - 6, y0: ry0 + y0 * C - 6, x1: rx0 + x1 * C + 8, y1: ry0 + y1 * C + 8 });
  }
  wins.sort((p, q) => q.cnt - p.cnt);
  let best = null;
  for (const w of wins.slice(0, 16)) {
    const r = starIn(fd, learned, white, Math.max(0, w.x0), Math.max(0, w.y0), Math.min(W - 1, w.x1), Math.min(H - 1, w.y1));
    if (r && (!best || r.score > best.score)) best = r;
  }
  return best;
}
let coarseBuf = null, coarseLab = null;

// The close look, in one window of the picture
function starIn(fd, learned, white, gx0, gy0, gx1, gy1) {
  const W = fd.width, H = fd.height, d = fd.data;
  const st = 1, gw = W, gh = H, n = W * H;
  if (!stampBuf || stampBuf.length !== n) { stampBuf = new Uint8Array(n); stampLab = new Int32Array(n); }
  const m = stampBuf, lab = stampLab;
  const pix = (gx, gy) => ((gy * st) * W + gx * st) * 4;
  for (let gy = gy0; gy <= gy1; gy++) for (let gx = gx0; gx <= gx1; gx++) {
    const j = pix(gx, gy), i = gy * gw + gx;
    m[i] = stickerPixel(learned, d[j], d[j + 1], d[j + 2]) ? 1 : 0; lab[i] = 0;
  }
  // The handle around the star: white, as the picture's whites look now (warm or cool light, bright or dim)
  const isWhite = (gx, gy) => {
    if (gx < 0 || gy < 0 || gx >= gw || gy >= gh) return 0;
    const j = pix(gx, gy), r = d[j], g = d[j + 1], b = d[j + 2], mx = Math.max(r, g, b);
    if (!white) return mx > 120 && (mx - Math.min(r, g, b)) / mx < 0.25 ? 1 : 0;
    const s2 = r + g + b + 1;
    // (down to under half as bright: one side of the handle is often in its own shadow)
    return mx > white[2] * 0.42 && Math.hypot(r / s2 - white[0], g / s2 - white[1]) < 0.05 ? 1 : 0;
  };
  const minN = Math.max(4, Math.round(n * 0.00002)), maxN = Math.round(n * 0.003);
  const paperW = corners ? Math.hypot((corners[1][0] - corners[0][0]) * gw, (corners[1][1] - corners[0][1]) * gh) : 0;
  let best = null, id = 0;
  const stack = [];
  for (let gy = gy0; gy <= gy1; gy++) {
    for (let gx = gx0; gx <= gx1; gx++) {
      const i0 = gy * gw + gx;
      if (!m[i0] || lab[i0]) continue;
      lab[i0] = ++id; stack.push(i0);
      let cnt = 0, sx = 0, sy = 0, x0 = gx, x1 = gx, y0 = gy, y1 = gy, lean = 0, bright = 0;
      blobPts.length = 0;
      while (stack.length) {
        const k = stack.pop(), x = k % gw, y = (k / gw) | 0;
        if (blobPts.length < 4000) blobPts.push(x, y);
        const j = pix(x, y), r = d[j], g = d[j + 1], b = d[j + 2], mn = Math.min(g, b);
        lean += (g - b) / Math.max(1, r - mn); bright += r;
        cnt++; sx += x; sy += y;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (x > gx0 && m[k - 1] && !lab[k - 1]) { lab[k - 1] = id; stack.push(k - 1); }
        if (x < gx1 && m[k + 1] && !lab[k + 1]) { lab[k + 1] = id; stack.push(k + 1); }
        if (y > gy0 && m[k - gw] && !lab[k - gw]) { lab[k - gw] = id; stack.push(k - gw); }
        if (y < gy1 && m[k + gw] && !lab[k + gw]) { lab[k + gw] = id; stack.push(k + gw); }
      }
      if (cnt < minN || cnt > maxN) continue;
      const cut = x0 <= 1 || y0 <= 1 || x1 >= gw - 2 || y1 >= gh - 2;
      if (cut) continue; // cut off by the picture's edge: can't judge it
      const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      // The star's own look (measured on the stamp): a cool pink with no orange in it (skin and nails lean
      // orange), bright (the red stickers are darker), roughly as wide as tall, and star-shaped: it fills
      // only part of its bounding box (a fingertip or nail fills more)
      if (!learned && (lean / cnt > 0.19 || bright / cnt < 178)) continue;
      const fill = cnt / (bw * bh);
      // Solid (a drawn outline, like a pencil heart, is hollow) and not too long (a tilted star looks squashed)
      if (bw > bh * 2.8 || bh > bw * 2.8 || fill < 0.42 || fill > 0.85) continue;
      // Star-shaped: going round from its middle, the edge reaches out in about five points
      const shape = starShaped(blobPts, sx / cnt, sy / cnt);
      // The marker's shape: a round dot, or a star. Big enough to judge and the other shape (or neither): skip
      // (a dot only has to not be a star: in bright light only part of it may match its colour, so it can look
      // uneven; the white handle all round, the black base and the crisp edge still have to be there)
      const wantDot = markerShape() === 'dot';
      if (wantDot ? shape === 'star' : !shape || shape === 'round') continue;
      // About the right size for the paper: a few percent of its width
      if (paperW && (Math.max(bw, bh) < Math.max(5, paperW * 0.006) || Math.max(bw, bh) > paperW * 0.07)) continue;
      // A white ring around it: the stamp's handle
      // (checked just outside the star and a little further out; a tilted handle shows less on one side)
      const cx = sx / cnt, cy = sy / cnt, rr = Math.max(bw, bh) * 1.1 + 2;
      let ring = 0;
      for (const f of [0.8, 1, 1.3]) {
        let tot = 0, wh = 0;
        for (let a = 0; a < 24; a++) {
          const X = Math.round(cx + Math.cos(a * 0.2618) * rr * f), Y = Math.round(cy + Math.sin(a * 0.2618) * rr * f);
          if (X < 0 || Y < 0 || X >= gw || Y >= gh) continue;
          tot++; wh += isWhite(X, Y);
        }
        ring = Math.max(ring, tot ? wh / tot : 0);
      }
      if (ring < 0.68) continue; // the star sits in the middle of the white handle: white nearly all round
      // A sticker has a crisp edge; a shadow or a smudge fades out. How much brighter it gets just outside
      // the blob's edge, on average
      let eSum = 0, eN = 0;
      for (let k = 0; k < blobPts.length; k += 6) {
        const x = blobPts[k], y = blobPts[k + 1], i = y * gw + x;
        if (x <= gx0 || x >= gx1 || y <= gy0 || y >= gy1) continue;
        if (lab[i - 1] === id && lab[i + 1] === id && lab[i - gw] === id && lab[i + gw] === id) continue; // inside, not on the edge
        const j0 = pix(x, y), v0 = 0.3 * d[j0] + 0.59 * d[j0 + 1] + 0.11 * d[j0 + 2]; // lightness (a red dot is as bright in red as white is)
        let vmax = v0;
        for (let dy = -3; dy <= 3; dy += 3) for (let dx = -3; dx <= 3; dx += 3) {
          const X = x + dx, Y = y + dy;
          if (X < 0 || Y < 0 || X >= gw || Y >= gh || lab[Y * gw + X] === id) continue;
          const j = pix(X, Y); vmax = Math.max(vmax, 0.3 * d[j] + 0.59 * d[j + 1] + 0.11 * d[j + 2]);
        }
        eSum += vmax - v0; eN++;
      }
      const edge = eN ? eSum / eN : 0;
      if (edge < (white ? white[2] : 200) * 0.08) continue; // soft edge: a shadow, not a sticker
      // Too small to count its points (a camera far from the paper): then the white handle all round and a
      // crisp edge have to be clear
      if (shape === 'small' && (ring < 0.65 || edge < (white ? white[2] : 200) * 0.14)) continue;
      // The stamp's black base: further out, past the white handle, part of the way round it's dark (a hand
      // may cover some of it). A spot on the paper has paper all round instead.
      let dark = 0;
      const sz = Math.max(bw, bh), darkV = (white ? white[2] : 200) * 0.35;
      for (const f of [2.8, 3.3, 3.8, 4.4]) {
        let tot = 0, dk = 0;
        for (let q = 0; q < 36; q++) {
          const X = Math.round(cx + Math.cos(q * 0.1745) * sz * f), Y = Math.round(cy + Math.sin(q * 0.1745) * sz * f);
          if (X < 0 || Y < 0 || X >= gw || Y >= gh) continue;
          tot++;
          const j = pix(X, Y);
          if (Math.max(d[j], d[j + 1], d[j + 2]) < darkV) dk++;
        }
        dark = Math.max(dark, tot ? dk / tot : 0);
      }
      if (dark < 0.08) continue;
      const score = ring + Math.min(1, edge / 60) * 0.5 + (shape !== 'small' ? 0.3 : 0) + dark * 1.5; // whitest surround, crispest edge, clearest shape, most base
      if (!best || score > best.score) best = { x: (cx + 0.5) * st, y: (cy + 0.5) * st, ring, r: rr * st, score };
    }
  }
  return best;
}
let stampBuf = null, stampLab = null;
const blobPts = [];

// Is this blob a star? Its outline, measured from the middle all the way round, should rise to four to six
// points with clear dips between them. (Small blobs are only blurry dots, so they get the benefit of the
// doubt: their fill and the white ring around them still have to fit.)
function starShaped(pts, cx, cy) {
  const n = pts.length / 2;
  if (n < 45) return 'small';
  // A tilted stamp shows the star squashed: stretch it back to round first (by its spread in each direction)
  let sxx = 0, syy = 0, sxy = 0;
  for (let k = 0; k < pts.length; k += 2) { const dx = pts[k] - cx, dy = pts[k + 1] - cy; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
  sxx /= n; syy /= n; sxy /= n;
  const tr = sxx + syy, det = sxx * syy - sxy * sxy, disc = Math.sqrt(Math.max(0, tr * tr / 4 - det));
  const l1 = tr / 2 + disc, l2 = Math.max(1e-6, tr / 2 - disc);
  const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy), ca = Math.cos(ang), sa = Math.sin(ang);
  const k2 = Math.sqrt(l1 / l2); // how much to stretch the short direction
  const B = 36, r = new Float32Array(B);
  for (let k = 0; k < pts.length; k += 2) {
    const ox = pts[k] - cx, oy = pts[k + 1] - cy;
    const u = ox * ca + oy * sa, v = (-ox * sa + oy * ca) * k2;
    const dx = u, dy = v, d = Math.hypot(dx, dy);
    const b = Math.floor(((Math.atan2(dy, dx) + Math.PI) / (2 * Math.PI)) * B) % B;
    if (d > r[b]) r[b] = d;
  }
  const sm = new Float32Array(B);
  for (let b = 0; b < B; b++) sm[b] = (r[(b + B - 1) % B] + 2 * r[b] + r[(b + 1) % B]) / 4;
  let mx = 0, mn = 1e9, mean = 0;
  for (let b = 0; b < B; b++) { mx = Math.max(mx, sm[b]); mn = Math.min(mn, sm[b]); mean += sm[b] / B; }
  // How much of its outer circle it fills (after the stretch): a dot fills nearly all of it, a five-point
  // star well under half. This holds at any size, where the outline's ups and downs get jagged when small.
  const fillCircle = (n * k2) / (Math.PI * mx * mx);
  if (fillCircle > 0.62 || mx < mn * 1.2) return 'round'; // round, like a dot (or a fingertip)
  if (fillCircle > 0.5) return false; // in between: neither clearly
  let tips = 0;
  for (let b = 0; b < B; b++) {
    const v = sm[b];
    if (v > mean * 1.05 && v >= sm[(b + B - 1) % B] && v > sm[(b + 1) % B]) tips++;
  }
  return tips >= 4 && tips <= 7 ? 'star' : false;
}

// The marker's colour (the red dot, or a sticker you taught), as a matcher
let stickerCache = null;
function stickerColor(white) {
  const taught = Array.isArray(S.stampColor);
  const c = taught ? S.stampColor : RED_DOT.color;
  const contrast = taught ? S.stampContrast : RED_DOT.contrast, w0 = taught ? S.stampWhite : RED_DOT.white;
  // The camera's colour balance and brightness drift (warm or cool light, a big purple note in view): scale
  // each of the sticker's colour channels the way the picture's whites have changed since it was taught,
  // as the camera's white balance does
  let [R, G, B] = c;
  const V00 = Math.max(R, G, B);
  let V = V00;
  if (white && Array.isArray(w0)) {
    const ref = [w0[0], w0[1], 1 - w0[0] - w0[1]], cur = [white[0], white[1], 1 - white[0] - white[1]];
    const clampG = (x) => Math.min(1.6, Math.max(0.6, x));
    R *= clampG(cur[0] / ref[0]); G *= clampG(cur[1] / ref[1]); B *= clampG(cur[2] / ref[2]);
    const k = Math.min(1.6, Math.max(0.35, white[2] / Math.max(1, w0[2]))) * V00 / Math.max(1, Math.max(R, G, B));
    R *= k; G *= k; B *= k;
    V = Math.max(R, G, B);
  }
  const sum = R + G + B + 1, sat = V ? (V - Math.min(R, G, B)) / V : 0;
  const cr = R / sum, cg = G / sum;
  // How close a pixel's colour must be: about half the way to the handle's colour (pale stickers get a
  // tight match, strong colours a looser one)
  // a strong colour (the red dot) can be matched loosely: skin, the pink note and the orange stickers are far
  // from it, and bright light washes it out towards pink
  const tol = Math.min(0.17, Math.max(0.016, (contrast || 0.06) * 0.6));
  return {
    match(r, g, b) {
      const s2 = r + g + b + 1, v = Math.max(r, g, b);
      if (v < V * 0.5 || v > V * 1.5 + 30) return false;
      const ss = v ? (v - Math.min(r, g, b)) / v : 0;
      if (Math.abs(ss - sat) > 0.22) return false;
      return Math.hypot(r / s2 - cr, g / s2 - cg) < tol;
    },
  };
}

// The picture's whites (paper and the stamp's handle): their colour balance and brightness, as
// [red share, green share, brightness]
function frameWhite(fd, x0 = 0, y0 = 0, x1 = fd.width - 1, y1 = fd.height - 1) {
  // The brightest of the plain (not strongly coloured) parts: paper and handle, whatever the light's colour
  // or level. Warm light makes white look yellowish and dim light makes it grey, so neither is ruled out.
  const W = fd.width, d = fd.data, px = [];
  for (let y = y0; y <= y1; y += 12) for (let x = x0; x <= x1; x += 12) {
    const j = (y * W + x) * 4, r = d[j], g = d[j + 1], b = d[j + 2], mx = Math.max(r, g, b);
    if (mx < 40 || (mx - Math.min(r, g, b)) / mx > 0.38) continue;
    px.push([r, g, b, mx]);
  }
  if (px.length < 40) return null;
  px.sort((p, q) => q[3] - p[3]);
  const top = px.slice(0, Math.max(30, Math.round(px.length * 0.35)));
  const med = (a) => a.sort((p, q) => p - q)[a.length >> 1];
  return [med(top.map((p) => p[0] / (p[0] + p[1] + p[2] + 1))), med(top.map((p) => p[1] / (p[0] + p[1] + p[2] + 1))), med(top.map((p) => p[3]))];
}

// Camera pixel -> fraction of the flattened sheet
function camToSheet(pt) {
  if (!corners) return null;
  const h = solveHomography(quadPx(), [[0, 0], [1, 0], [1, 1], [0, 1]]);
  if (!h) return null;
  const dd = h[6] * pt.x + h[7] * pt.y + 1;
  return { u: (h[0] * pt.x + h[1] * pt.y + h[2]) / dd, v: (h[3] * pt.x + h[4] * pt.y + h[5]) / dd };
}

// Each wall box's place on the sheet (fractions): as you marked it, or the template's
const sheetQuads = () => (S.sheetBoxMode === 'mark' ? markedQuads()
  : sheetLayout().boxes.map((b) => ({ id: b.id, quad: [[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]] })));


// Which wall box a point on the sheet is over (for the status line while pressing)
function boxNear(at) {
  if (!at) return null;
  const inQuad = (q, u, v) => {
    let inside = false;
    for (let i = 0, j = 3; i < 4; j = i++) {
      const [xi, yi] = q[i], [xj, yj] = q[j];
      if ((yi > v) !== (yj > v) && u < ((xj - xi) * (v - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  const quads = sheetQuads();
  let best = null, bd = 0.12; // or the nearest, within 12% of the sheet
  for (const m of quads) {
    if (inQuad(m.quad, at.u, at.v)) return m.id;
    const cx = m.quad.reduce((a, c) => a + c[0], 0) / 4, cy = m.quad.reduce((a, c) => a + c[1], 0) / 4;
    const hw = Math.max(...m.quad.map((c) => Math.abs(c[0] - cx))), hh = Math.max(...m.quad.map((c) => Math.abs(c[1] - cy)));
    const dist = Math.hypot(Math.max(0, Math.abs(at.u - cx) - hw), Math.max(0, Math.abs(at.v - cy) - hh));
    if (dist < bd) { bd = dist; best = m.id; }
  }
  return best;
}

// The wall box a stamp landed on, using the boxes as read from this sheet
function stampedBoxId(at, drawn, boxes) {
  if (drawn) {
    const px = Math.round(at.u * rw), py = Math.round(at.v * rh), R = Math.round(Math.max(rw, rh) * 0.1);
    for (let r = 0; r <= R; r += 2) {          // the label under the star, or the nearest one around it
      for (let a = 0; a < (r ? 16 : 1); a++) {
        const x = px + Math.round(Math.cos(a * 0.3927) * r), y = py + Math.round(Math.sin(a * 0.3927) * r);
        if (x < 0 || y < 0 || x >= rw || y >= rh) continue;
        const b = drawn.byLabel.get(drawn.label[y * rw + x]);
        if (b) return b.id;
      }
    }
  }
  return boxNear(at) || (boxes.length === 1 ? boxes[0].id : null);
}

function stampTick(now, inkCount) {
  if (!corners || !(paperSeen || paperMode === 'locked') || !inkBuf) { stamp.state = 'idle'; stamp.seen = null; stamp.badge = null; setSheetStatus('Frame the sheet first: drag the corner dots onto it, then press Lock.'); return; }
  if (stamp.refind) { refindTick(now); return; }
  // No boxes lined up yet: look for sticky notes and drawn boxes on their own, about once a second
  // (until every box is found, or you've dragged one yourself)
  if (!S.sheetBoxesByHand && Object.keys(S.sheetBoxes || {}).length < sheetLayout().boxes.length + (designMode() ? 1 : 0) && now - (stamp.autoAt || 0) > 2500 && stamp.state === 'idle' && !stamp.seen) {
    stamp.autoAt = now;
    placeBoxesForMe();
  }
  // The star has to show up in two frames running, near the same spot, before it counts (a one-frame
  // look-alike is ignored)
  const raw = findStampStar(frameData);
  const prevRaw = stamp.raw;
  stamp.raw = raw;
  const star = raw && prevRaw && Math.hypot(raw.x - prevRaw.x, raw.y - prevRaw.y) < Math.max(20, raw.r * 3) ? raw : null;
  const at = star ? camToSheet(star) : null;
  const onSheet = at && at.u > -0.05 && at.u < 1.05 && at.v > -0.05 && at.v < 1.05;
  stamp.seen = onSheet ? star : null;
  if (onSheet) { stamp.at = at; stamp.lastSeen = now; }
  updateCells(stamp.state !== 'idle' || !!raw);
  const box = onSheet ? boxNear(at) : null;
  // the ghost follows every sighting (a moving hand isn't seen twice in the same spot); pressing still needs two
  {
    const rawAt = raw ? camToSheet(raw) : null;
    const rawOn = rawAt && rawAt.u > -0.05 && rawAt.u < 1.05 && rawAt.v > -0.05 && rawAt.v < 1.05;
    sendStampGhost(rawOn ? boxNear(rawAt) : null, rawOn ? rawAt : null, now);
  }
  sendInkCue(now);
  const idleText = () => (designMode()
    ? (!S.designChosen ? 'Draw your design on one box and stamp it first: that box becomes your design box.'
      : !stampDesign ? 'Draw a stamp design in the design box, then hold the stamp on it to ink it.' : `Stamp your design anywhere inside the four boxes${sheet.count ? ` (${sheet.count} of ${roundSize()} prints)` : ''}.`)
    : sheet.count ? `${sheet.count} of ${roundSize()} squares on the wall. Stamp the next one.` : 'Hold the stamp on a square.');
  if (stamp.badge && stamp.badge.until && now > stamp.badge.until) stamp.badge = null; // "Sent" has shown long enough

  // 1. Stamp put down on a square. While it moves around only the ghost shows; once it has stayed put for a
  //    moment, the loading ring fills over one second with the sketching sound. Moving it off (or away)
  //    before the ring is full cancels it, with no sound.
  if (stamp.state === 'idle' || stamp.state === 'settle' || stamp.state === 'hover' || stamp.state === 'held') {
    const cancelLoading = () => { if (stamp.state === 'hover') { stamp.badge = null; stampSound.stopSketch(); sheet.justSent = 0; setSheetStatus(idleText()); } };
    if (!box) {
      // A finger over the marker for a moment doesn't cancel it
      if (stamp.state !== 'idle' && now - (stamp.lastSeen || 0) < 400) return;
      cancelLoading();
      stamp.state = 'idle';
      if (!(sheet.justSent && now - sheet.justSent < 4000)) setSheetStatus(idleText());
      return;
    }
    const moved = stamp.anchor && Math.hypot(at.u - stamp.anchor.u, at.v - stamp.anchor.v) > STAMP_MOVE;
    if (stamp.state === 'idle' || box !== stamp.box || moved) {
      cancelLoading();
      stamp.state = 'settle'; stamp.anchor = at; stamp.box = box; stamp.settleSince = now;
      return;
    }
    if (stamp.state === 'held') return; // printed on this hold: lift or move it to print again
    if (stamp.state === 'settle') {
      if (now - stamp.settleSince < settleFor(box)) return; // still deciding where to stamp
      stamp.state = 'hover'; stamp.hold = at; stamp.since = now;
      stampSound.startSketch(); // pencil sketching while the stamp loads
    }
    const hold = holdFor(box), left = hold - (now - stamp.since);
    if (left > 0) {
      const n = Math.ceil(left / 1000);
      stamp.badge = { box, text: n > 1 ? String(n) : 'Hold', progress: 1 - left / hold };
      setSheetStatus(designMode() && !S.designChosen ? 'Inking from this box… hold it' : `Stamp on ${boxName(box)}… hold it`);
      return;
    }
    stampSound.stopSketch();
    // Printing lands on the hold itself: it only needs where the stamp is, not a clear view of the box.
    // (Inking still needs the lift: the stamp covers the design it reads.)
    if (designMode() && S.designChosen && box !== DESIGN_ID) {
      stamp.cleanFor = stamp.calmFor = 0;
      printDesign(now, box, stamp.hold || at);
      stamp.state = 'held'; stamp.heldAt = now;
      return;
    }
    stamp.state = 'pressed'; stamp.goneSince = 0;
    stamp.badge = { box, text: 'Remove your hand', progress: 1 };
    setSheetStatus(`${boxName(box)} is stamped. Remove your hand.`);
    return;
  }
  // 2. Stamped: wait for the stamp to leave the camera's view
  if (stamp.state === 'pressed') {
    if (onSheet && (!box || box === stamp.box)) { stamp.goneSince = 0; return; } // still on (or near) its square
    if (!stamp.goneSince) { stamp.goneSince = now; return; }
    if (now - stamp.goneSince < 180) return; // a finger over the star for a moment isn't leaving
    stamp.state = 'lifted'; stamp.liftedAt = now; stamp.cleanFor = stamp.calmFor = 0;
    stamp.badge = { box: stamp.box, text: 'Sending…', progress: 1 };
    setSheetStatus(`Sending ${boxName(stamp.box)}…`);
    return;
  }
  // 3. Gone: check the hand has really left the square, then read it and send it
  if (stamp.state === 'lifted') {
    if (onSheet && box === stamp.box) { stamp.state = 'pressed'; stamp.goneSince = 0; stamp.badge = { box: stamp.box, text: 'Remove your hand', progress: 1 }; return; }
    // Already on another square: this one has been left, so send it now and start counting the new one
    if (box) {
      sendStamped(now, inkCount);
      stamp.state = 'settle'; stamp.anchor = at; stamp.box = box; stamp.settleSince = now;
      return;
    }
    // The hand has gone when the square looks as it did before the stamp came (the stamp leaves no mark),
    // or when nothing has moved over it for half a second and it's mostly as before. It never waits more
    // than 1.5 seconds: by then the hand is gone (and a very noisy camera can't hold it up).
    const sq = squareState(stamp.box);
    stamp.cleanFor = sq.changed < 0.04 ? (stamp.cleanFor || now) : 0;
    stamp.calmFor = sq.moving === 0 && sq.changed < 0.25 ? (stamp.calmFor || now) : 0;
    const ready = (stamp.cleanFor && now - stamp.cleanFor > 120) || (stamp.calmFor && now - stamp.calmFor > 500)
      || now - stamp.liftedAt > 1500;
    if (!ready) {
      const waiting = now - stamp.liftedAt > 900;
      stamp.badge = { box: stamp.box, text: waiting ? 'Move your hand away' : 'Sending…', progress: 1 };
      setSheetStatus(waiting ? `Waiting for the hand to leave ${boxName(stamp.box)}…` : `Sending ${boxName(stamp.box)}…`);
      return;
    }
    sendStamped(now, inkCount);
    stamp.state = 'idle';
  }
}

// ---------- Build your own stamp ----------
// The design box holds the visitor's stamp design. Holding the stamp on it "inks" the stamp: the drawing is
// read, trimmed to the drawing itself, and kept (in one random colour, with a brush texture if that's on).
// Holding the stamp anywhere inside one of the four wall boxes then prints that design on the wall at that
// exact spot, at the print size you set. Prints build up into a pattern; each glows on its own clock.
let stampDesign = null; // { pts: [u, v, r, g, b, ...] in 0..1, hex }
function quadToUnit(q) { return solveHomography(q.map(([x, y]) => [x * rw, y * rh]), [[0, 0], [1, 0], [1, 1], [0, 1]]); }

function inkDesign(now) {
  fullInk();
  const m = markedQuads().find((q) => q.id === DESIGN_ID);
  const h = m && quadToUnit(m.quad);
  if (!h) return;
  const qp = m.quad.map(([x, y]) => [x * rw, y * rh]), mask = inkBuf.mask, unit = [];
  const x0 = Math.max(0, Math.floor(Math.min(...qp.map((c) => c[0])))), x1 = Math.min(rw - 1, Math.ceil(Math.max(...qp.map((c) => c[0]))));
  const y0 = Math.max(0, Math.floor(Math.min(...qp.map((c) => c[1])))), y1 = Math.min(rh - 1, Math.ceil(Math.max(...qp.map((c) => c[1]))));
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    if (!mask[y * rw + x]) continue;
    const X = x + 0.5, Y = y + 0.5, d = h[6] * X + h[7] * Y + 1;
    const u = (h[0] * X + h[1] * Y + h[2]) / d, v = (h[3] * X + h[4] * Y + h[5]) / d;
    if (u < DESIGN_INSET || u > 1 - DESIGN_INSET || v < DESIGN_INSET || v > 1 - DESIGN_INSET) continue; // not the note's own edge or curl
    unit.push(u, v);
  }
  if (unit.length / 2 < 20) {
    stamp.inkFailAt = now; stamp.inkedAt = 0;
    stamp.badge = { box: DESIGN_ID, text: 'Nothing drawn here', progress: 1, until: now + 2500, warn: true };
    setSheetStatus('Draw your stamp design in the design box first, then hold the stamp on it.');
    return;
  }
  // Trim to the drawing and centre it, keeping its proportions (the print is a square that fits it)
  let mnu = 1, mxu = 0, mnv = 1, mxv = 0;
  for (let k = 0; k < unit.length; k += 2) { mnu = Math.min(mnu, unit[k]); mxu = Math.max(mxu, unit[k]); mnv = Math.min(mnv, unit[k + 1]); mxv = Math.max(mxv, unit[k + 1]); }
  const sz = Math.max(mxu - mnu, mxv - mnv, 1e-3), cu = (mnu + mxu) / 2, cv = (mnv + mxv) / 2;
  for (let k = 0; k < unit.length; k += 2) { unit[k] = (unit[k] - cu) / sz + 0.5; unit[k + 1] = (unit[k + 1] - cv) / sz + 0.5; }
  let ci;
  do { ci = Math.floor(Math.random() * SHEET_COLORS.length); } while (ci === sheet.lastColor && SHEET_COLORS.length > 1);
  sheet.lastColor = ci;
  const hex = SHEET_COLORS[ci], R = parseInt(hex.slice(1, 3), 16), G = parseInt(hex.slice(3, 5), 16), B = parseInt(hex.slice(5, 7), 16);
  let pts;
  if (S.sheetTexture) pts = texturize(unit, 1, hex).pts;
  else { pts = []; for (let k = 0; k < unit.length; k += 2) pts.push(unit[k], unit[k + 1], R, G, B); }
  stampDesign = { pts, hex };
  drawDesignThumb();
  sendGhostDesign();
  stampSound.inked(); // a juicy squelch of ink as the design comes up onto the stamp
  stamp.inkedAt = now; stamp.inkFailAt = 0;
  stamp.badge = { box: DESIGN_ID, text: 'Inked', progress: 1, until: now + 2000 };
  setSheetStatus('Your stamp is inked. Now stamp it anywhere inside the four boxes.');
  sheet.justSent = now;
}

function printDesign(now, boxId, at) {
  if (!stampDesign) {
    stamp.badge = { box: boxId, text: 'Ink it first', progress: 1, until: now + 2500, warn: true };
    setSheetStatus('Ink the stamp first: hold it on the design box, then stamp the boxes.');
    sheet.justSent = now;
    return;
  }
  const place = printPlace(boxId, at);
  if (!place) return;
  const { p, cu, cv, sw, shh } = place;
  if (sheet.clearTimer) doClear(true); // the last round had its time: start a fresh wall
  const room = Math.max(0, MAX_POINTS - pointCount), dp = stampDesign.pts, list = [];
  for (let k = 0; k < dp.length; k += 5) {
    const bu = cu + (dp[k] - 0.5) * sw, bv = cv + (dp[k + 1] - 0.5) * shh;
    if (bu < 0 || bu > 1 || bv < 0 || bv > 1) continue; // stays inside its box
    for (const [ox, oy] of [[0, 0], [0.35, 0.2]]) { // two particles per point: a fuller print
      list.push(p.x + (bu + ox * 0.004 * sw) * p.w, p.y + (bv + oy * 0.004 * shh) * p.h, dp[k + 2], dp[k + 3], dp[k + 4]);
    }
  }
  let arr = new Float32Array(list);
  if (arr.length / 5 > room) arr = arr.slice(0, Math.floor(room) * 5);
  if (!arr.length) return;
  sheet.n++;
  sheet.count++;
  const group = `print:${sheet.n}`;
  const rect = { x: p.x + (cu - sw / 2) * p.w, y: p.y + (cv - shh / 2) * p.h, w: sw * p.w, h: shh * p.h };
  const bounds = { x: p.x, y: p.y, w: p.w, h: p.h }; // its wall box: the print drifts inside and bumps off its edges
  sheetChunks.set(group, { pts: arr, box: group, rect, bounds });
  pointCount += arr.length / 5;
  // each print is its own "box" for the glow, so every print stays lit and pulses on its own clock
  CH.postMessage({ type: 'sheet', group, box: group, rect, bounds });
  CH.postMessage({ type: 'add', aspect: rw / rh, res: Math.max(rw, rh), pts: arr, group });
  stampSound.printed(); // the peel as the print appears, then the magic as it glows
  stamp.badge = { box: boxId, text: 'Printed', progress: 1, until: now + 1500 };
  const total = roundSize();
  if (sheet.count >= total) {
    sheet.clearTimer = setTimeout(() => { sheet.clearTimer = 0; doClear(true); }, S.sheetClearAfter * 1000);
    setSheetStatus(`Print ${sheet.count} of ${total}. The wall clears in ${S.sheetClearAfter} s.`);
  } else setSheetStatus(`Print ${sheet.count} of ${total}. Move or lift the stamp to print again, or ink a new design.`);
  sheet.justSent = now;
}

// The first box stamped becomes the design box; the other four are matched to the wall boxes by where they
// sit (as the wall boxes are arranged). Stays so until the boxes are found again.
function chooseDesignBox(id) {
  S.designChosen = true;
  if (id !== DESIGN_ID && rw) {
    const quads = markedQuads();
    const chosen = quads.find((q) => q.id === id);
    const rest = quads.filter((q) => q.id !== id).map((q) => {
      const px = q.quad.map(([x, y]) => [x * rw, y * rh]);
      return { quad: px, cx: px.reduce((a, c) => a + c[0], 0) / 4, cy: px.reduce((a, c) => a + c[1], 0) / 4 };
    });
    const matched = matchToLayout(rest, sheetLayout().boxes);
    const boxes = { [DESIGN_ID]: chosen.quad.map(([x, y]) => [x, y]) };
    for (const m of matched) boxes[m.id] = m.quad.map(([x, y]) => [x / rw, y / rh]);
    S.sheetBoxes = boxes;
    S.sheetBoxesByHand = true; // keep this arrangement
    stamp.box = DESIGN_ID;
  }
  save();
  if (rw) drawPaperAndInk();
}

// Where a print would go: the stamp's spot in its box (0..1 across and down) and the print's size there,
// as a square of "print size" × the box's width (in the box's real proportions)
function printPlace(boxId, at) {
  const m = markedQuads().find((q) => q.id === boxId), h = m && quadToUnit(m.quad);
  const p = mapParts().parts.find((x) => x.id === boxId);
  if (!h || !p || !at) return null;
  const X = at.u * rw, Y = at.v * rh, d = h[6] * X + h[7] * Y + 1;
  const cu = Math.min(1, Math.max(0, (h[0] * X + h[1] * Y + h[2]) / d)), cv = Math.min(1, Math.max(0, (h[3] * X + h[4] * Y + h[5]) / d));
  const sh = S.shapes.find((x) => x.id === boxId);
  const aspect = (sh && sh.aspect) || 1, sw = S.printSize, shh = S.printSize * aspect;
  return { p, cu, cv, sw, shh, rect: { x: p.x + (cu - sw / 2) * p.w, y: p.y + (cv - shh / 2) * p.h, w: sw * p.w, h: shh * p.h } };
}

// Once inked, the wall shows a faint ghost of the design wherever the stamp is over a box (and a soft trail
// as it moves), brightening through the one-second hold, so visitors see where it will print
let ghostShown = false;
function sendStampGhost(box, at, now) {
  const over = designMode() && stampDesign && box && box !== DESIGN_ID && at;
  const place = over ? printPlace(box, at) : null;
  if (!place) {
    if (ghostShown) { CH.postMessage({ type: 'stampGhost', rect: null }); ghostShown = false; }
    return;
  }
  const loading = stamp.state === 'hover' && stamp.box === box, ready = stamp.state === 'pressed' && stamp.box === box;
  const done = stamp.state === 'held' && stamp.box === box;
  const progress = loading ? Math.min(1, (now - stamp.since) / STAMP_HOLD) : ready || done ? 1 : 0;
  // moving: just the ghost; loading: the ring filling; ready: full ring and "lift"; done: printed on the hold
  CH.postMessage({ type: 'stampGhost', rect: place.rect, progress, state: done ? 'done' : ready ? 'ready' : loading ? 'loading' : 'moving' });
  ghostShown = true;
}
// Inking happens off the wall (on the design box), so the wall shows its own cue: the ring filling while the
// stamp is held on the design box, "Remove your hand" when it's full, then "Inked!" with the design
let inkCueOn = false;
function sendInkCue(now) {
  let cue = null;
  if (designMode()) {
    // the design box, or any box before one is picked (the first box stamped becomes the design box)
    const onDesign = !!stamp.box && (stamp.box === DESIGN_ID || !S.designChosen);
    const hold = holdFor(stamp.box || DESIGN_ID);
    if (onDesign && stamp.state === 'hover') cue = { state: 'loading', progress: Math.min(1, (now - stamp.since) / hold) };
    else if (onDesign && stamp.state === 'pressed') cue = { state: 'ready', progress: 1 };
    else if (onDesign && stamp.state === 'lifted') cue = { state: 'reading', progress: 1 };
    else if (stamp.inkedAt && now - stamp.inkedAt < 2200) cue = { state: 'done', progress: 1 };
    else if (stamp.inkFailAt && now - stamp.inkFailAt < 2500) cue = { state: 'empty', progress: 0 };
  }
  if (cue) { CH.postMessage({ type: 'inkCue', ...cue }); inkCueOn = true; }
  else if (inkCueOn) { CH.postMessage({ type: 'inkCue', state: null }); inkCueOn = false; }
}

// The design, for the ghost (a lighter copy: a few thousand points is plenty)
function sendGhostDesign() {
  if (!stampDesign) return;
  const d = stampDesign.pts, step = Math.max(1, Math.ceil(d.length / 5 / 4000)), out = [];
  for (let k = 0; k < d.length; k += 5 * step) out.push(d[k], d[k + 1], d[k + 2], d[k + 3], d[k + 4]);
  CH.postMessage({ type: 'stampDesign', pts: out });
}

function drawDesignThumb() {
  const c = $('designThumb'), x = c.getContext('2d'), W = c.width, H = c.height;
  x.fillStyle = '#0c0d10'; x.fillRect(0, 0, W, H);
  if (!stampDesign) { x.fillStyle = '#5a5e68'; x.font = '12px -apple-system, sans-serif'; x.textAlign = 'center'; x.fillText('No design yet', W / 2, H / 2 + 4); return; }
  const d = stampDesign.pts;
  for (let k = 0; k < d.length; k += 5) { x.fillStyle = `rgb(${d[k + 2]},${d[k + 3]},${d[k + 4]})`; x.fillRect(4 + d[k] * (W - 8), 4 + d[k + 1] * (H - 8), 1.5, 1.5); }
}
drawDesignThumb();

// Design check: the design box straightened, with the ink found at the current threshold in pink, and
// beside it the design as the stamp would pick it up (trimmed and centred). Uses the ink already found
// for this frame, so it costs only the two small drawings.
let checkImg = null;
function drawDesignCheck() {
  const cv = $('checkBox'), cr = $('checkRead');
  if (!cv || cv.offsetParent === null) return; // hidden
  const W = cv.width, H = cv.height, c = cv.getContext('2d'), r = cr.getContext('2d');
  const m = markedQuads().find((q) => q.id === DESIGN_ID);
  const toSheet = m && solveHomography([[0, 0], [1, 0], [1, 1], [0, 1]], m.quad.map(([x, y]) => [x * rw, y * rh]));
  c.fillStyle = r.fillStyle = '#0c0d10'; c.fillRect(0, 0, W, H); r.fillRect(0, 0, cr.width, cr.height);
  if (!toSheet || !inkBuf) {
    c.fillStyle = '#5a5e68'; c.font = '12px -apple-system, sans-serif'; c.textAlign = 'center';
    c.fillText('No design box found', W / 2, H / 2 + 4);
    $('checkCount').textContent = 'What the stamp picks up';
    return;
  }
  if (!checkImg || checkImg.width !== W) checkImg = new ImageData(W, H);
  const o = checkImg.data, mask = inkBuf.mask, src = rect.data, unit = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const u = (x + 0.5) / W, v = (y + 0.5) / H, e = toSheet[6] * u + toSheet[7] * v + 1;
    const sx = Math.round((toSheet[0] * u + toSheet[1] * v + toSheet[2]) / e), sy = Math.round((toSheet[3] * u + toSheet[4] * v + toSheet[5]) / e);
    const j = (y * W + x) * 4;
    o[j + 3] = 255;
    if (sx < 0 || sy < 0 || sx >= rw || sy >= rh) { o[j] = o[j + 1] = o[j + 2] = 20; continue; }
    const i = sy * rw + sx, s4 = i * 4;
    const edge = u < DESIGN_INSET || u > 1 - DESIGN_INSET || v < DESIGN_INSET || v > 1 - DESIGN_INSET;
    if (mask[i] && !edge) { o[j] = 255; o[j + 1] = 91; o[j + 2] = 209; unit.push(u, v); }
    else if (edge) { const g = (src[s4] + src[s4 + 1] + src[s4 + 2]) / 3 * 0.25; o[j] = o[j + 1] = o[j + 2] = g; }
    else { o[j] = src[s4] * 0.6; o[j + 1] = src[s4 + 1] * 0.6; o[j + 2] = src[s4 + 2] * 0.6; }
  }
  c.putImageData(checkImg, 0, 0);
  // What the stamp would pick up: the ink trimmed to the drawing and centred, as inking does
  const n = unit.length / 2;
  $('checkCount').textContent = n < 20 ? 'Nothing picked up' : `What the stamp picks up (${n} dots)`;
  if (n < 20) return;
  let mnu = 1, mxu = 0, mnv = 1, mxv = 0;
  for (let k = 0; k < unit.length; k += 2) { mnu = Math.min(mnu, unit[k]); mxu = Math.max(mxu, unit[k]); mnv = Math.min(mnv, unit[k + 1]); mxv = Math.max(mxv, unit[k + 1]); }
  const sz = Math.max(mxu - mnu, mxv - mnv, 1e-3), cu = (mnu + mxu) / 2, cvv = (mnv + mxv) / 2, RW = cr.width, pad = 8;
  const dot = Math.max(1.5, (RW - 2 * pad) / (W * sz));
  r.fillStyle = '#ffffff';
  for (let k = 0; k < unit.length; k += 2) {
    r.fillRect(pad + ((unit[k] - cu) / sz + 0.5) * (RW - 2 * pad) - dot / 2, pad + ((unit[k + 1] - cvv) / sz + 0.5) * (RW - 2 * pad) - dot / 2, dot, dot);
  }
}

// The ink with the pencil pass too (for reading a square right now)
function fullInk() {
  if (!inkBuf || !rect) return lastInkCount;
  lastInkCount = extractInk(rect, { ...S, ignoreSkin: false }, inkBuf);
  if (S.faintLines > 0) lastInkCount = addFaintLines(rect, S, inkBuf, 0.2 - 0.14 * S.faintLines);
  return lastInkCount;
}

// Read the stamped square and send it to the wall; the badge says how it went
function sendStamped(now, inkCount) {
  if (designMode()) {
    stamp.cleanFor = stamp.calmFor = 0;
    if (!S.designChosen) {
      // the first box stamped is the design box (once all five boxes have been found)
      const want = sheetLayout().boxes.length + 1;
      if (Object.keys(S.sheetBoxes || {}).length < want) {
        stamp.badge = { box: stamp.box, text: 'Boxes not found yet', progress: 1, until: now + 2500, warn: true };
        setSheetStatus(`Not all ${want} boxes are found yet. Keep hands off the sheet and press Find boxes again, then stamp your design box.`);
        sheet.justSent = now;
        return;
      }
      chooseDesignBox(stamp.box);
    }
    if (stamp.box === DESIGN_ID) inkDesign(now); else printDesign(now, stamp.box, stamp.hold || stamp.at);
    return;
  }
  const before = sheet.count, id = stamp.box;
  inkCount = fullInk();
  captureSheet(inkCount, stamp.hold || stamp.at);
  stamp.cleanFor = stamp.calmFor = 0;
  stamp.badge = sheet.count > before
    ? { box: id, text: 'Sent', progress: 1, until: now + 2000 }
    : { box: id, text: 'Nothing drawn here', progress: 1, until: now + 2500, warn: true };
}

// Has the hand left the square? The sheet is watched as a grid of small cells (8×8 pixel averages), which
// smooths out camera noise. Each cell keeps a clean value: what it looks like with nothing over it, taken
// whenever it has held still for half a second while no stamp is in use. A square is clear again when its
// cells match their clean values, after allowing for the camera brightening or darkening the whole picture
// (phones adjust exposure when a hand leaves).
const CELL = 8;
let cells = null; // { w, h, cur, prev, clean, still }
function updateCells(lockClean) {
  if (!inkBuf) return;
  const cw = Math.ceil(rw / CELL), ch = Math.ceil(rh / CELL), n = cw * ch;
  if (!cells || cells.w !== cw || cells.h !== ch) {
    cells = { w: cw, h: ch, cur: new Float32Array(n), prev: new Float32Array(n), clean: new Float32Array(n).fill(-1), still: new Uint8Array(n), sum: new Float32Array(n), cnt: new Uint16Array(n) };
  }
  const g = inkBuf.gray, { cur, prev, clean, still, sum, cnt } = cells;
  sum.fill(0); cnt.fill(0);
  for (let y = 0; y < rh; y++) {
    const row = ((y / CELL) | 0) * cw;
    for (let x = 0; x < rw; x++) { const c = row + ((x / CELL) | 0); sum[c] += g[y * rw + x]; cnt[c]++; }
  }
  // How much cells flicker from frame to frame with nothing happening (camera noise), so "moving" means
  // clearly more than that
  const flick = [];
  for (let c = 0; c < n; c++) { cur[c] = sum[c] / Math.max(1, cnt[c]); if (c % 3 === 0) flick.push(Math.abs(cur[c] - prev[c])); }
  flick.sort((p, q) => p - q);
  const moveT = Math.max(6, (flick[flick.length >> 1] || 0) * 4);
  cells.noise = moveT;
  for (let c = 0; c < n; c++) {
    still[c] = Math.abs(cur[c] - prev[c]) > moveT ? 0 : Math.min(255, still[c] + 1);
    if (!lockClean && (still[c] >= 4 || clean[c] < 0)) clean[c] = clean[c] < 0 ? cur[c] : clean[c] * 0.5 + cur[c] * 0.5;
    prev[c] = cur[c];
  }
}
// How much of a square differs from its clean look (0..1), and how much of it is moving (0..1)
function squareState(id) {
  const m = sheetQuads().find((q) => q.id === id);
  if (!m || !cells) return { changed: 1, moving: 1 };
  const { w: cw, h: ch, cur, clean, still } = cells;
  // The whole picture's brightness shift since the clean look (the middle value, so a hand doesn't skew it)
  const shifts = [];
  for (let c = 0; c < cur.length; c += 5) if (clean[c] >= 0) shifts.push(cur[c] - clean[c]);
  shifts.sort((p, q) => p - q);
  const shift = shifts.length ? shifts[shifts.length >> 1] : 0;
  const x0 = Math.max(0, Math.floor((Math.min(...m.quad.map((c) => c[0])) * rw) / CELL)), x1 = Math.min(cw - 1, Math.floor((Math.max(...m.quad.map((c) => c[0])) * rw) / CELL));
  const y0 = Math.max(0, Math.floor((Math.min(...m.quad.map((c) => c[1])) * rh) / CELL)), y1 = Math.min(ch - 1, Math.floor((Math.max(...m.quad.map((c) => c[1])) * rh) / CELL));
  let tot = 0, changed = 0, moving = 0;
  const changeT = Math.max(14, (cells.noise || 6) * 1.5);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const c = y * cw + x;
    if (clean[c] < 0) continue;
    tot++;
    if (Math.abs(cur[c] - clean[c] - shift) > changeT) changed++;
    if (still[c] < 2) moving++;
  }
  return { changed: tot ? changed / tot : 1, moving: tot ? moving / tot : 1 };
}

// The stamp's badge on its box: a ring that fills over the 2 seconds, a star in the middle, and the
// countdown (or what to do next) underneath. Drawn on the camera view and the flattened paper.
function drawStampStar(c, x, y, r) {
  c.beginPath();
  for (let k = 0; k < 10; k++) {
    const a = -Math.PI / 2 + (k * Math.PI) / 5, rr = k % 2 ? r * 0.45 : r;
    const px = x + Math.cos(a) * rr, py = y + Math.sin(a) * rr;
    k ? c.lineTo(px, py) : c.moveTo(px, py);
  }
  c.closePath();
  c.fill();
}
function drawStampBadge(c, x, y, R, badge) {
  const pink = '#ff5bd1';
  c.save();
  c.beginPath(); c.arc(x, y, R, 0, Math.PI * 2);
  c.fillStyle = 'rgba(12, 12, 16, 0.72)'; c.fill();
  c.lineWidth = Math.max(2, R * 0.12);
  c.strokeStyle = 'rgba(255, 91, 209, 0.3)'; c.stroke();
  c.beginPath(); c.arc(x, y, R, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.min(1, badge.progress));
  c.strokeStyle = pink; c.stroke();
  c.fillStyle = badge.text === 'Sent' ? '#5fd38d' : badge.warn ? '#ffb547' : pink;
  drawStampStar(c, x, y, R * 0.5);
  // The number (or words) under the circle, on a dark pill
  const big = badge.text.length <= 2;
  const fs = Math.max(12, big ? R * 0.75 : R * 0.32);
  c.font = `700 ${fs}px -apple-system, BlinkMacSystemFont, sans-serif`;
  c.textAlign = 'center'; c.textBaseline = 'middle';
  const tw = c.measureText(badge.text).width, ph = fs * 1.4, py = y + R + ph * 0.7;
  c.fillStyle = 'rgba(12, 12, 16, 0.85)';
  c.beginPath();
  if (c.roundRect) c.roundRect(x - tw / 2 - fs * 0.5, py - ph / 2, tw + fs, ph, ph / 2); else c.rect(x - tw / 2 - fs * 0.5, py - ph / 2, tw + fs, ph);
  c.fill();
  c.fillStyle = '#fff';
  c.fillText(badge.text, x, py + 1);
  c.restore();
}
// Where the stamped box is: its centre and size, in sheet fractions
function stampBoxSpot(id) {
  const m = sheetQuads().find((q) => q.id === id);
  if (!m) return null;
  const xs = m.quad.map((c) => c[0]), ys = m.quad.map((c) => c[1]);
  return { u: xs.reduce((a, v) => a + v, 0) / 4, v: ys.reduce((a, v) => a + v, 0) / 4, w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}
function drawStampOnPaper() {
  if (!stampMode() || !stamp.badge) return;
  const sp = stampBoxSpot(stamp.badge.box);
  if (!sp) return;
  const R = Math.max(14, Math.min(sp.w * rw, sp.h * rh) * 0.22);
  drawStampBadge(paperCtx, sp.u * rw, sp.v * rh, R, stamp.badge);
}
function drawStampOnCamera(u) {
  if (!stampMode() || !stamp.badge || !corners) return;
  const sp = stampBoxSpot(stamp.badge.box);
  if (!sp) return;
  const h = solveHomography([[0, 0], [1, 0], [1, 1], [0, 1]], quadPx());
  if (!h) return;
  const at = (U, V) => { const d = h[6] * U + h[7] * V + 1; return [(h[0] * U + h[1] * V + h[2]) / d, (h[3] * U + h[4] * V + h[5]) / d]; };
  const [x, y] = at(sp.u, sp.v);
  const [ax] = at(sp.u - sp.w / 2, sp.v), [bx] = at(sp.u + sp.w / 2, sp.v);
  const [, ay] = at(sp.u, sp.v - sp.h / 2), [, by] = at(sp.u, sp.v + sp.h / 2);
  const R = Math.max(14 * u, Math.min(Math.abs(bx - ax), Math.abs(by - ay)) * 0.22);
  drawStampBadge(camCtx, x, y, R, stamp.badge);
}

// Submit: read the sheet under the camera now
function submitSheet() {
  if (!sheetMode()) return;
  if (!corners || !(paperSeen || paperMode === 'locked') || !inkBuf || !rw) { setSheetStatus('No sheet found. Place it under the camera so its outline shows (or drag the corner dots onto it), then press Submit.'); return; }
  fullInk();
  if (lastInkCount <= 30) { setSheetStatus("There's no drawing on the sheet yet."); return; }
  captureSheet(lastInkCount);
  const b = $('btnSubmitSheet');
  b.classList.add('flash');
  setTimeout(() => b.classList.remove('flash'), 180);
}
$('btnSubmitSheet').addEventListener('click', submitSheet);

// ---------- Output view: the ink in your wall boxes ----------
// Each wall box, where it's mapped on the wall, with the ink from its box on the sheet straightened into it
// (the camera picture shows faintly underneath). The view is zoomed to the mapped boxes.
let outView = null;
function drawBoxesOutput() {
  const shapes = S.shapes.filter((sh) => sh.quad);
  const W = 480;
  if (!shapes.length || !rw) { inkCtx.clearRect(0, 0, inkCv.width, inkCv.height); return; }
  // The boxes' extent on the wall, with a margin, in projector pixels
  const SW = screenSize.w, SH = screenSize.h;
  const xs = shapes.flatMap((sh) => sh.quad.map((c) => c[0] * SW)), ys = shapes.flatMap((sh) => sh.quad.map((c) => c[1] * SH));
  let x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const m = Math.max(x1 - x0, y1 - y0) * 0.06;
  x0 -= m; x1 += m; y0 -= m; y1 += m;
  const H = Math.max(60, Math.min(600, Math.round((W * (y1 - y0)) / Math.max(1, x1 - x0))));
  if (inkCv.width !== W || inkCv.height !== H) { inkCv.width = W; inkCv.height = H; }
  if (!outView || outView.width !== W || outView.height !== H) outView = new ImageData(W, H);
  const o = outView.data;
  for (let i = 0; i < o.length; i += 4) { o[i] = 10; o[i + 1] = 11; o[i + 2] = 14; o[i + 3] = 255; }
  const k = W / (x1 - x0);
  const toCv = ([fx, fy]) => [(fx * SW - x0) * k, (fy * SH - y0) * k];
  const marks = new Map(markedQuads().map((mq) => [mq.id, mq.quad]));
  const mask = inkBuf.mask, src = rect.data, a = MARK_INSET, span = 1 - 2 * MARK_INSET;
  const outlines = [];
  for (const sh of shapes) {
    const Q = sh.quad.map(toCv);
    const mq = marks.get(sh.id);
    outlines.push({ sh, Q });
    if (!mq) continue;
    const toUnit = solveHomography(Q, [[0, 0], [1, 0], [1, 1], [0, 1]]);
    const toSheet = solveHomography([[0, 0], [1, 0], [1, 1], [0, 1]], mq.map(([u, v]) => [u * rw, v * rh]));
    if (!toUnit || !toSheet) continue;
    const bx0 = Math.max(0, Math.floor(Math.min(...Q.map((c) => c[0])))), bx1 = Math.min(W - 1, Math.ceil(Math.max(...Q.map((c) => c[0]))));
    const by0 = Math.max(0, Math.floor(Math.min(...Q.map((c) => c[1])))), by1 = Math.min(H - 1, Math.ceil(Math.max(...Q.map((c) => c[1]))));
    for (let y = by0; y <= by1; y++) {
      for (let x = bx0; x <= bx1; x++) {
        const X = x + 0.5, Y = y + 0.5, d = toUnit[6] * X + toUnit[7] * Y + 1;
        const tu = (toUnit[0] * X + toUnit[1] * Y + toUnit[2]) / d, tv = (toUnit[3] * X + toUnit[4] * Y + toUnit[5]) / d;
        if (tu < 0 || tu > 1 || tv < 0 || tv > 1) continue;
        const su = a + tu * span, sv = a + tv * span, e = toSheet[6] * su + toSheet[7] * sv + 1;
        const sx = Math.round((toSheet[0] * su + toSheet[1] * sv + toSheet[2]) / e), sy = Math.round((toSheet[3] * su + toSheet[4] * sv + toSheet[5]) / e);
        const j = (y * W + x) * 4;
        if (sx < 0 || sy < 0 || sx >= rw || sy >= rh) { o[j] = o[j + 1] = o[j + 2] = 24; continue; }
        const i = sy * rw + sx;
        if (mask[i]) { o[j] = 255; o[j + 1] = 154; o[j + 2] = 46; }
        else { const s4 = i * 4; o[j] = src[s4] * 0.3; o[j + 1] = src[s4 + 1] * 0.3; o[j + 2] = src[s4 + 2] * 0.3; }
      }
    }
  }
  inkCtx.putImageData(outView, 0, 0);
  // Outlines and names, in each box's colour
  inkCtx.font = '600 12px -apple-system, sans-serif';
  outlines.forEach(({ sh, Q }) => {
    const col = shapeColor(Math.max(0, S.shapes.indexOf(sh)));
    inkCtx.strokeStyle = col; inkCtx.lineWidth = 1.5;
    inkCtx.beginPath();
    Q.forEach(([x, y], j) => (j ? inkCtx.lineTo(x, y) : inkCtx.moveTo(x, y)));
    inkCtx.closePath(); inkCtx.stroke();
    inkCtx.fillStyle = col;
    inkCtx.fillText(sh.name || '', Q[0][0] + 5, Q[0][1] + 15);
  });
  // The stamp's badge on its wall box too
  if (stampMode() && stamp.badge) {
    const o2 = outlines.find((ol) => ol.sh.id === stamp.badge.box);
    if (o2) {
      const cx = o2.Q.reduce((t, c) => t + c[0], 0) / 4, cy = o2.Q.reduce((t, c) => t + c[1], 0) / 4;
      const r = Math.max(12, Math.min(Math.max(...o2.Q.map((c) => c[0])) - Math.min(...o2.Q.map((c) => c[0])), Math.max(...o2.Q.map((c) => c[1])) - Math.min(...o2.Q.map((c) => c[1]))) * 0.2);
      drawStampBadge(inkCtx, cx, cy, r, stamp.badge);
    }
  }
}

// ---------- Boxes you mark yourself ----------
// Instead of finding drawn boxes, you drag each wall box's four corners onto its box on the sheet, in the
// "Paper, flattened" view. They're saved (as fractions of the sheet) and every Submit reads through them.
// A thin strip along the inside of each marked box is skipped, so the drawn box line isn't picked up.
const MARK_INSET = 0.03;
const designMode = () => sheetMode() && S.stampAction === 'design';
const DESIGN_ID = 'design';
const DESIGN_INSET = 0.08; // a note's edges curl and cast shadows: leave a wider margin than the wall boxes
function markedQuads() {
  const { boxes } = sheetLayout();
  const saved = S.sheetBoxes || {};
  const out = boxes.map((b) => ({
    id: b.id, name: b.name,
    quad: Array.isArray(saved[b.id]) && saved[b.id].length === 4 ? saved[b.id]
      : [[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]], // start from the template's place
  }));
  // Build your own stamp: one more box, where the stamp's design is drawn (it isn't on the wall)
  if (designMode()) {
    out.push({ id: DESIGN_ID, name: S.designChosen ? 'Stamp design' : 'Design? (the first box you stamp)', design: true,
      quad: Array.isArray(saved[DESIGN_ID]) && saved[DESIGN_ID].length === 4 ? saved[DESIGN_ID] : [[0.03, 0.62], [0.2, 0.62], [0.2, 0.92], [0.03, 0.92]] });
  }
  return out;
}
// Same shape as findDrawnBoxes' result, so captureSheet reads them the same way
function markedBoxes() {
  const n = rw * rh;
  const label = new Int32Array(n), depth = new Float32Array(n);
  const byLabel = new Map(), found = [];
  markedQuads().forEach((m, k) => {
    const q = m.quad.map(([x, y]) => [x * rw, y * rh]);
    const h = solveHomography(q, [[0, 0], [1, 0], [1, 1], [0, 1]]);
    if (!h) return;
    const id = k + 1;
    byLabel.set(id, { id: m.id, h });
    found.push({ quad: q, name: m.name });
    const x0 = Math.max(0, Math.floor(Math.min(...q.map((c) => c[0])))), x1 = Math.min(rw - 1, Math.ceil(Math.max(...q.map((c) => c[0]))));
    const y0 = Math.max(0, Math.floor(Math.min(...q.map((c) => c[1])))), y1 = Math.min(rh - 1, Math.ceil(Math.max(...q.map((c) => c[1]))));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const X = x + 0.5, Y = y + 0.5, d = h[6] * X + h[7] * Y + 1;
        const u = (h[0] * X + h[1] * Y + h[2]) / d, v = (h[3] * X + h[4] * Y + h[5]) / d;
        if (u < MARK_INSET || u > 1 - MARK_INSET || v < MARK_INSET || v > 1 - MARK_INSET) continue;
        const i = y * rw + x;
        label[i] = id; depth[i] = 1e6;
      }
    }
  });
  return found.length ? { label, depth, edge: 0, byLabel, boxes: found } : null;
}

let markDrag = null; // { id, corner (0-3, or -1 = whole box), last: [x, y] }
let pickingDesign = false;
$('btnPickDesign').addEventListener('click', () => {
  pickingDesign = !pickingDesign;
  $('btnPickDesign').classList.toggle('active', pickingDesign);
  if (pickingDesign) setSheetStatus('Click the design box in the Input view.');
});
function drawMarkedBoxes() {
  for (const c of [paperCtx]) {
    markedQuads().forEach((m, k) => {
      const i = S.shapes.findIndex((sh) => sh.id === m.id);
      const col = m.design ? '#ffffff' : shapeColor(Math.max(0, i));
      const q = m.quad.map(([x, y]) => [x * rw, y * rh]);
      c.lineWidth = 2;
      c.strokeStyle = col;
      c.setLineDash([]);
      c.beginPath();
      q.forEach(([x, y], j) => (j ? c.lineTo(x, y) : c.moveTo(x, y)));
      c.closePath();
      c.stroke();
      // the part that's actually read (inside the skipped edge strip)
      const h = solveHomography([[0, 0], [1, 0], [1, 1], [0, 1]], q);
      if (h) {
        const at = (u, v) => { const d = h[6] * u + h[7] * v + 1; return [(h[0] * u + h[1] * v + h[2]) / d, (h[3] * u + h[4] * v + h[5]) / d]; };
        const a = MARK_INSET, b = 1 - MARK_INSET;
        c.setLineDash([4, 4]);
        c.lineWidth = 1;
        c.beginPath();
        [at(a, a), at(b, a), at(b, b), at(a, b)].forEach(([x, y], j) => (j ? c.lineTo(x, y) : c.moveTo(x, y)));
        c.closePath();
        c.stroke();
        c.setLineDash([]);
      }
      q.forEach(([x, y]) => {
        c.beginPath(); c.arc(x, y, 6, 0, Math.PI * 2);
        c.fillStyle = col; c.fill();
        c.lineWidth = 1.5; c.strokeStyle = '#000'; c.stroke();
      });
      c.fillStyle = col;
      c.font = '600 13px -apple-system, sans-serif';
      c.fillText(m.name || `Box ${k + 1}`, q[0][0] + 8, q[0][1] + 18);
    });
  }
}
function paperPoint(e) {
  const r = e.currentTarget.getBoundingClientRect();
  return [((e.clientX - r.left) / r.width) * rw, ((e.clientY - r.top) / r.height) * rh, r.width / rw];
}
function inQuadPx(q, x, y) {
  let inside = false;
  for (let a = 0, b = 3; a < 4; b = a++) {
    const [xa, ya] = q[a], [xb, yb] = q[b];
    if ((ya > y) !== (yb > y) && x < ((xb - xa) * (y - ya)) / (yb - ya) + xa) inside = !inside;
  }
  return inside;
}
for (const cv of [paperCv]) {
  cv.addEventListener('pointerdown', (e) => {
    if (!sheetMode() || S.sheetBoxMode !== 'mark' || !rw) return;
    const [x, y, k] = paperPoint(e);
    const marks = markedQuads();
    if (pickingDesign) {
      // The box clicked becomes the design box (and the one that was the design box takes its place)
      const hit = [...marks].reverse().find((m) => inQuadPx(m.quad.map(([qx, qy]) => [qx * rw, qy * rh]), x, y));
      pickingDesign = false;
      $('btnPickDesign').classList.remove('active');
      if (!hit) { setSheetStatus('No box there. Press Pick the design box and click inside one of the outlines.'); return; }
      if (hit.id !== DESIGN_ID) {
        const d = marks.find((m) => m.id === DESIGN_ID);
        if (!S.sheetBoxes) S.sheetBoxes = {};
        S.sheetBoxes[DESIGN_ID] = hit.quad.map(([qx, qy]) => [qx, qy]);
        S.sheetBoxes[hit.id] = d.quad.map(([qx, qy]) => [qx, qy]);
        S.sheetBoxesByHand = true;
      }
      S.designChosen = true;
      save();
      setSheetStatus('That box is now the design box.');
      sheet.justSent = performance.now();
      drawPaperAndInk();
      e.preventDefault();
      return;
    }
    let best = null, bd = 14 / k; // corner hit radius: 14 screen px
    for (const m of marks) m.quad.forEach(([qx, qy], j) => {
      const d = Math.hypot(qx * rw - x, qy * rh - y);
      if (d < bd) { bd = d; best = { id: m.id, corner: j }; }
    });
    if (!best) {
      for (let j = marks.length - 1; j >= 0; j--) {
        if (inQuadPx(marks[j].quad.map(([qx, qy]) => [qx * rw, qy * rh]), x, y)) { best = { id: marks[j].id, corner: -1 }; break; }
      }
    }
    if (!best) return;
    if (!S.sheetBoxes) S.sheetBoxes = {};
    S.sheetBoxesByHand = true; // you've lined them up yourself: stop placing them automatically
    S.sheetBoxes[best.id] = marks.find((m) => m.id === best.id).quad.map(([qx, qy]) => [qx, qy]);
    markDrag = { ...best, last: [x / rw, y / rh] };
    try { cv.setPointerCapture(e.pointerId); } catch {}
    e.preventDefault();
  });
  cv.addEventListener('pointermove', (e) => {
    if (!markDrag) return;
    const [x, y] = paperPoint(e);
    const u = Math.min(1, Math.max(0, x / rw)), v = Math.min(1, Math.max(0, y / rh));
    const q = S.sheetBoxes[markDrag.id];
    if (markDrag.corner >= 0) q[markDrag.corner] = [u, v];
    else {
      const du = u - markDrag.last[0], dv = v - markDrag.last[1];
      for (const c of q) { c[0] += du; c[1] += dv; }
    }
    markDrag.last = [u, v];
    drawPaperAndInk();
  });
  const up = () => { if (markDrag) { markDrag = null; save(); } };
  cv.addEventListener('pointerup', up);
  cv.addEventListener('pointercancel', up);
}
$('btnResetMarks').addEventListener('click', () => {
  // Place the outlines for you: on the sticky notes and drawn boxes the camera sees now. Then drag to fine-tune.
  S.sheetBoxesByHand = false;
  S.designChosen = false;
  const r = placeBoxesForMe();
  if (!r) { setSheetStatus('Frame the paper first, then try again.'); return; }
  const got = r.notes + r.drawn;
  const parts = [r.notes && `${r.notes} sticky note${r.notes === 1 ? '' : 's'}`, r.drawn && `${r.drawn} drawn box${r.drawn === 1 ? '' : 'es'}`].filter(Boolean).join(' and ');
  setSheetStatus(!got ? "Couldn't find any boxes. Keep hands off the sheet, or drag the outlines onto your boxes."
    : got < r.total ? `Found ${parts}. Drag the other ${r.total - got === 1 ? 'outline' : 'outlines'} onto ${r.total - got === 1 ? 'its box' : 'their boxes'}.`
    : `Found ${parts}. Drag the dots to fine-tune if needed.`);
  if (rw) drawPaperAndInk();
});

// Called from doClear: a fresh round
function sheetCleared() {
  clearTimeout(sheet.clearTimer);
  sheet.clearTimer = 0;
  sheet.count = 0;
  sheetChunks.clear();
  if (sheetMode()) setSheetStatus(sheet.state === 'taken' ? 'Wall cleared. Take the sheet away for the next one.' : 'Wall cleared. Waiting for a sheet.');
}

// The printed sheet: every mapped box in light blue (too faint to count as ink), named, laid out as on the wall
$('btnSheetTemplate').addEventListener('click', () => {
  const { landscape, boxes } = sheetLayout();
  if (!boxes.length) return;
  const ratio = PAPER_RATIO[S.paper] || 1.4142;
  const W = landscape ? 2400 : Math.round(2400 / ratio), H = landscape ? Math.round(2400 / ratio) : 2400;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const x = c.getContext('2d');
  x.fillStyle = '#fff';
  x.fillRect(0, 0, W, H);
  x.strokeStyle = '#a9cdf9';
  x.fillStyle = '#a9cdf9';
  x.lineWidth = 6;
  x.textAlign = 'center';
  x.font = '600 34px -apple-system, Helvetica, sans-serif';
  for (const b of boxes) {
    x.strokeRect(b.x * W, b.y * H, b.w * W, b.h * H);
    x.fillText(b.name || '', (b.x + b.w / 2) * W, b.y * H - 16);
  }
  x.font = '500 30px -apple-system, Helvetica, sans-serif';
  x.fillText('Draw inside the boxes with a dark marker', W / 2, H - 0.035 * H);
  const url = c.toDataURL('image/png');
  const size = S.paper === 'letter' ? 'letter' : 'A4';
  const win = window.open('', '_blank');
  if (!win) return;
  win.document.write(`<!doctype html><title>Sheet template</title><style>@page{size:${size} ${landscape ? 'landscape' : 'portrait'};margin:0}html,body{margin:0;height:100%}img{width:100%;height:100%;object-fit:contain;display:block}</style><img src="${url}" onload="setTimeout(()=>print(),300)">`);
  win.document.close();
});

sheetModeChanged();

initShapes();
phonesModeChanged();
