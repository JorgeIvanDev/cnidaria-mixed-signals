// Loads and runs the vision models. Used by the worker, and directly when a worker is not possible.
export const VISION_RUNTIME = '0.10.21';
const CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@' + VISION_RUNTIME, MODELS = 'https://storage.googleapis.com/mediapipe-models/';
let face = null, pose = null, people = 0, stamp = 0, mesh = [], small = null;

export async function init(count, blank, stage = () => {}) {
  const errors = {};
  if (!face || !pose) {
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

/** `images`: for faces, one or more views of the same frame; for bodies, the whole frame. */
export function run(kind, images, now) {
  const start = performance.now();
  if (kind === 'face') {
    const views = images.map(image => { const r = face.detect(image); return { faces: r.faceLandmarks || [], shapes: (r.faceBlendshapes || []).map(b => b.categories.map(c => ({ categoryName: c.categoryName, score: c.score }))), matrices: (r.facialTransformationMatrixes || []).map(m => ({ data: Array.from(m.data) })) }; });
    return { views, ms: performance.now() - start };
  }
  stamp = Math.max(stamp + 1, now); const r = pose.detectForVideo(images[0], stamp), poses = r.landmarks || [];
  return { poses, worlds: r.worldLandmarks || [], looks: poses.length ? clothing(images[0], poses) : [], ms: performance.now() - start };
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
