// Loads and runs the vision models. Used by the worker, and directly when a worker is not possible.
export const VISION_RUNTIME = '0.10.21';
const CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@' + VISION_RUNTIME, MODELS = 'https://storage.googleapis.com/mediapipe-models/';
let face = null, pose = null, people = 0, stamp = 0, mesh = [], small = null;

/**
 * The models draw with WebGL 2, which old browsers, Lockdown Mode and workers before iOS 17 do not offer. Asking first
 * saves downloading 20 MB only to find out.
 */
function needWebGL() {
  const c = typeof document === 'undefined' ? new OffscreenCanvas(1, 1) : document.createElement('canvas'), gl = c.getContext('webgl2');
  if (!gl) throw Error('WebGL 2 is not available here, and the vision models need it'); gl.getExtension('WEBGL_lose_context')?.loseContext();
}

export async function init(count, blank, stage = () => {}) {
  const errors = {};
  if (!face || !pose) {
    needWebGL();
    stage('vision library');
    const m = await import(CDN + '/vision_bundle.mjs'), files = await m.FilesetResolver.forVisionTasks(CDN + '/wasm');
    mesh = (m.FaceLandmarker.FACE_LANDMARKS_TESSELATION || []).map(l => [l.start, l.end]);
    const load = async (key, make) => { try { return await make(); } catch (e) { errors[key] = String(e?.message || e); return null; } };
    // Still-image mode for faces: each call gets a different person's crop, so frame-to-frame tracking inside the model would mix people up.
    stage('face model'); face ||= await load('face', () => m.FaceLandmarker.createFromOptions(files, { baseOptions: { modelAssetPath: MODELS + 'face_landmarker/face_landmarker/float16/1/face_landmarker.task' }, runningMode: 'IMAGE', numFaces: count + 1, outputFaceBlendshapes: true, outputFacialTransformationMatrixes: true }));
    stage('body model'); pose ||= await load('pose', () => m.PoseLandmarker.createFromOptions(files, { baseOptions: { modelAssetPath: MODELS + 'pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task' }, runningMode: 'VIDEO', numPoses: count + 1 }));
  }
  // One more than agreed, so an extra person can be noticed.
  if (people !== count) { await face?.setOptions({ numFaces: count + 1 }); await pose?.setOptions({ numPoses: count + 1 }); people = count; }
  stage('trial run');
  // Loading can succeed on a device that cannot run the model (no WebGL), so try each once before calling it ready.
  for (const k of ['face', 'pose']) if (k === 'face' ? face : pose) try { run(k, [blank], performance.now()); } catch (e) { errors[k] = String(e?.message || e); close(k); }
  return { face: !!face, pose: !!pose, mesh, errors };
}

/**
 * `images`: for faces, one or more views of the same frame; for bodies, the whole frame. `scales`: how many picture
 * pixels stand for one camera pixel in each face view, when the picture quality of its faces should be judged as well.
 */
export function run(kind, images, now, scales = null) {
  const start = performance.now();
  if (kind === 'face') {
    const views = images.map(image => { const r = face.detect(image); return { faces: r.faceLandmarks || [], shapes: (r.faceBlendshapes || []).map(b => b.categories.map(c => ({ categoryName: c.categoryName, score: c.score }))), matrices: (r.facialTransformationMatrixes || []).map(m => ({ data: Array.from(m.data) })) }; }), ms = performance.now() - start;
    if (scales) views.forEach((v, n) => { if (scales[n]) v.clarity = v.faces.map(f => clarity(images[n], scales[n], f[1])); });
    return { views, ms };
  }
  stamp = Math.max(stamp + 1, now); const r = pose.detectForVideo(images[0], stamp), poses = r.landmarks || [];
  return { poses, worlds: r.worldLandmarks || [], looks: poses.length ? clothing(images[0], poses) : [], ms: performance.now() - start };
}

let sheet = null;
/**
 * How far the detail in a face picture stands above camera noise. Noise is the typical second difference between pixels
 * one and a half camera pixels apart: smooth shading does not raise it, and enlarging the crop does not blur it away, so
 * the result does not depend on the crop. Clear pictures give 15 and more, very grainy ones 2-3.
 * `at`: the nose tip, relative to the picture.
 */
export function clarity(image, scale, at = { x: 0.5, y: 0.5 }) {
  const N = 128, start = (v, size) => Math.max(0, Math.min(size - N, Math.round(v * size - N / 2))), a = start(at.x, image.width), b = start(at.y, image.height); sheet ||= typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(N, N) : Object.assign(document.createElement('canvas'), { width: N, height: N });
  const g = sheet.getContext('2d', { willReadFrequently: true }); g.drawImage(image, a, b, N, N, 0, 0, N, N); // the surroundings of the face, not resized
  const d = g.getImageData(0, 0, N, N).data, L = (x, y) => { const i = (y * N + x) * 4; return 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2]; }, step = Math.max(1, Math.ceil(1.5 * scale)), rough = []; let n = 0, sum = 0, squares = 0;
  for (let y = 0; y < N; y += 3) for (let x = 0; x < N; x += 3) { const v = L(x, y); n++; sum += v; squares += v * v; if (x + 2 * step < N) rough.push(Math.abs(v - 2 * L(x + step, y) + L(x + 2 * step, y))); }
  const mean = sum / n, noise = rough.sort((p, q) => p - q)[rough.length >> 1] / (0.6745 * Math.sqrt(6)), spread = Math.sqrt(Math.max(0, squares / n - mean * mean - noise * noise));
  return Math.round(10 * spread / Math.max(noise, 0.5)) / 10;
}
/**
 * Average clothing colour on each chest, as three numbers that change little with brightness. Used only to tell
 * participants apart after they cross; it stays in memory, is not a face or body measurement, and is never reported.
 */
function clothing(image, poses) {
  const W = image.width, H = image.height, w = 160, h = Math.max(1, Math.round(w * H / W));
  small ||= (typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : document.createElement('canvas')); if (small.width !== w || small.height !== h) { small.width = w; small.height = h; }
  const g = small.getContext('2d', { willReadFrequently: true }); g.drawImage(image, 0, 0, w, h); const d = g.getImageData(0, 0, w, h).data;
  let all = 0; for (let i = 0; i < d.length; i += 4) all += d[i] + d[i + 1] + d[i + 2]; all /= d.length / 4;
  const middle = v => v.sort((a, b) => a - b)[v.length >> 1];
  return poses.map(p => {
    const L = p[11], R = p[12]; if ((L.visibility ?? 0) < 0.5 || (R.visibility ?? 0) < 0.5) return null;
    const ax = L.x * w, ay = L.y * h, bx = R.x * w, by = R.y * h, wide = Math.hypot(ax - bx, ay - by), px = [[], [], []]; if (wide < 4) return null;
    for (const down of [0.25, 0.4, 0.55, 0.7]) for (const side of [-0.12, 0, 0.12]) { const x = Math.round((ax + bx) / 2 + side * (ax - bx)), y = Math.round((ay + by) / 2 + side * (ay - by) + down * wide); if (x < 0 || y < 0 || x >= w || y >= h) continue; const i = (y * w + x) * 4; for (let c = 0; c < 3; c++) px[c].push(d[i + c]); }
    if (px[0].length < 4) return null; const [r, gr, b] = px.map(middle); return [Math.log((r + 8) / (gr + 8)), Math.log((b + 8) / (gr + 8)), 0.5 * Math.log((r + gr + b + 24) / (all + 24))];
  });
}
export function close(kind) { if (kind !== 'pose') { try { face?.close(); } catch { /* closed */ } face = null; } if (kind !== 'face') { try { pose?.close(); } catch { /* closed */ } pose = null; } }
