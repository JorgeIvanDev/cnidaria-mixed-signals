// Classic worker on purpose: MediaPipe's loader needs importScripts, which module workers do not have.
let core;
onmessage = async ({ data: { id, type, count, kind, image, now } }) => {
  try {
    core ||= await import('./vision-core.js');
    if (type === 'init') postMessage({ id, result: await core.init(count, image, stage => postMessage({ id, stage })) });
    else postMessage({ id, result: core.run(kind, image, now) });
  } catch (e) { postMessage({ id, error: String(e?.message || e) }); } finally { image?.close?.(); }
};
