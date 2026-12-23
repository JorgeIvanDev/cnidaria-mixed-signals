// Classic worker on purpose: MediaPipe's loader needs importScripts, which module workers do not have.
let core;
onmessage = async ({ data: { id, type, count, kind, images, now, scales } }) => {
  try {
    core ||= await import('./vision-core.js');
    if (type === 'init') postMessage({ id, result: await core.init(count, images[0], stage => postMessage({ id, stage })) });
    else postMessage({ id, result: core.run(kind, images, now, scales) });
  } catch (e) { postMessage({ id, error: String(e?.message || e) }); } finally { for (const i of images || []) i.close?.(); }
};
