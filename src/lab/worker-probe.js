const V = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21', M = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task'; let face;
onmessage = async e => { try {
  if (e.data === 'load') { const m = await import(V + '/vision_bundle.mjs'), f = await m.FilesetResolver.forVisionTasks(V + '/wasm'); face = await m.FaceLandmarker.createFromOptions(f, { baseOptions: { modelAssetPath: M }, runningMode: 'IMAGE', numFaces: 2, outputFaceBlendshapes: true }); postMessage({ ok: true }); }
  else { const t = performance.now(), r = face.detect(e.data); e.data.close(); postMessage({ ok: true, faces: r.faceLandmarks.length, ms: performance.now() - t }); }
} catch (x) { postMessage({ ok: false, error: String(x?.message || x) }); } };
