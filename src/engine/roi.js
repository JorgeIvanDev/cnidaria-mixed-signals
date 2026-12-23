// Where to look for each face. The face model shrinks whatever it is given to a small square, so a distant face in a
// whole frame disappears: with the real model a drawn face 100 px wide in 1280x720 was missed, but found in a crop.
// All boxes are in frame pixels: centre x, y and `size` (the larger side of the face).
const CROP_SCALE = 1.8, SEEN = 0.5;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

export function faceBox(points, width, height) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const p of points) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); }
  return { x: (x0 + x1) / 2 * width, y: (y0 + y1) / 2 * height, size: Math.max((x1 - x0) * width, (y1 - y0) * height, 1) };
}
/**
 * Head position from body landmarks: works at distances where the face detector does not. With the face hidden (turned
 * away, or covered) it is placed above the shoulders. Null when neither is visible.
 */
export function headBox(pose, width, height) {
  const P = i => ({ x: pose[i].x * width, y: pose[i].y * height }), ok = (...ids) => ids.every(i => (pose[i].visibility ?? 0) >= SEEN);
  if (!ok(0)) {
    if (!ok(11, 12)) return null;
    const w = dist(P(11), P(12)); return w > 8 ? { x: (P(11).x + P(12).x) / 2, y: (P(11).y + P(12).y) / 2 - 0.75 * w, size: 0.64 * w } : null;
  }
  const sizes = [];
  if (ok(7, 8)) sizes.push(1.35 * dist(P(7), P(8))); // ears; too small in profile
  if (ok(11, 12)) { const m = { x: (P(11).x + P(12).x) / 2, y: (P(11).y + P(12).y) / 2 }; sizes.push(0.85 * dist(P(0), m)); }
  if (!sizes.length) return null;
  return { x: P(0).x, y: P(0).y, size: Math.max(...sizes) };
}
/** Square crop around a face. It may extend past the frame; drawing fills the outside. */
export function cropFor(box, scale = CROP_SCALE) { const side = Math.max(24, box.size * scale); return { x: box.x - side / 2, y: box.y - side / 2, side }; }
/** Whether a head lies well inside a crop, so a detector given that crop should find it. */
export const inCrop = (box, c) => { const room = c.side / 2 - 0.35 * box.size; return Math.abs(box.x - c.x - c.side / 2) < room && Math.abs(box.y - c.y - c.side / 2) < room; };
/** Squares that cover the frame along its long side, for finding someone whose body is not visible. */
export function tiles(width, height) {
  const side = Math.min(width, height), long = Math.max(width, height), n = Math.max(1, Math.ceil(long / side * 1.5));
  return Array.from({ length: n }, (_, i) => { const at = n === 1 ? 0 : (long - side) * i / (n - 1); return width >= height ? { x: at, y: 0, side } : { x: 0, y: at, side }; });
}
/** Landmarks from crop coordinates to frame coordinates. z keeps MediaPipe's rule of sharing x's scale. */
export const fromCrop = (points, c, width, height) => points.map(p => ({ x: (c.x + p.x * c.side) / width, y: (c.y + p.y * c.side) / height, z: (p.z || 0) * c.side / width }));
