// Loads and runs the vision models. Used by the worker, and directly when a worker is not possible.
export const VISION_RUNTIME = '0.10.21';
const CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@' + VISION_RUNTIME, MODELS = 'https://storage.googleapis.com/mediapipe-models/';
let face = null, pose = null, people = 0, stamp = 0, mesh = [];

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
  if (people !== count) { await face?.setOptions({ numFaces: count + 1 }); await pose?.setOptions({ numPoses: count + 1 }); people = count; }
  stage('trial run');
  // Loading can succeed on a device that cannot run the model (no WebGL), so try each once before calling it ready.
  for (const k of ['face', 'pose']) if (k === 'face' ? face : pose) try { run(k, blank, performance.now()); } catch (e) { errors[k] = String(e?.message || e); close(k); }
  return { face: !!face, pose: !!pose, mesh, errors };
}
export function run(kind, image, now) {
  const start = performance.now();
  if (kind === 'face') { const r = face.detect(image); return { faces: r.faceLandmarks || [], shapes: (r.faceBlendshapes || []).map(b => b.categories.map(c => ({ categoryName: c.categoryName, score: c.score }))), matrices: (r.facialTransformationMatrixes || []).map(m => ({ data: Array.from(m.data) })), ms: performance.now() - start }; }
  stamp = Math.max(stamp + 1, now); const r = pose.detectForVideo(image, stamp);
  return { poses: r.landmarks || [], worlds: r.worldLandmarks || [], ms: performance.now() - start };
}
export function close(kind) { if (kind !== 'pose') { try { face?.close(); } catch { /* closed */ } face = null; } if (kind !== 'face') { try { pose?.close(); } catch { /* closed */ } pose = null; } }
