# V0.5 audit and V0.7 engine

## What has and has not been tested

- **Tested:** measurement maths against synthetic geometry and signals with known answers, and the real page in Chromium with fake devices and mock models.
- **Not tested:** the real MediaPipe models, real faces or voices, Safari or any iPhone. The model hosts were unreachable from the development environment.
- So the results below show that the maths and plumbing are right. They are **not** evidence of accuracy on people. Laughter thresholds and confidence cut-offs are engineering defaults, not validated values.

## Defects found in V0.5

"Reproduced" means shown by running the original code. "Read" means found by inspection only.

| # | Defect | Evidence | V0.7 |
|---|---|---|---|
| 1 | Pitch above 400 Hz is reported at a subharmonic, in the range where laughs often sit | Reproduced: 450→225, 700→350, 900→300 Hz | Under 1% error from 80 to 1000 Hz |
| 2 | Resampling to 16 kHz lets high frequencies fold into the model's input | Reproduced: 10 kHz at 48 kHz input is cut by only 5.9 dB | Cut by more than 60 dB |
| 3 | Turning the head looks like an iris movement | Reproduced: 30° turn with centred iris gives +0.20 | 0.00 |
| 4 | Turning the head inflates mouth opening and width | Reproduced: +22% at 35° | No change |
| 5 | Head tilt is exaggerated when the head is also turned | Reproduced: 25° reads as 29.7° at 35° yaw | 25.0° |
| 6 | Iris position is reported with closed eyes | Reproduced | Missing, "eyes closed" |
| 7 | Median of foot angles near ±180° points the wrong way | Reproduced: 0° instead of 180° | Circular median |
| 8 | A dead or interrupted microphone is logged as −100 dBFS | Reproduced | Missing, with a reason |
| 9 | One false extra detection ends the whole scan | Reproduced in browser | Frame withheld; stops on 3 within 1.5 s |
| 10 | Vision has no load limit | Reproduced: 99% of wall time with 80 ms models | 56% in the same setup |
| 11 | Absent laughter categories score 0 | Reproduced | Missing |
| 12 | All result segments are pooled, so a padded remainder can set the top label. 1.000 s was sent to a 0.975 s model | Pooling reproduced with a constructed result; whether the real runtime returns a second segment is unconfirmed | Exactly 0.975 s; first segment only |
| 13 | One-second windows do not overlap, so short laughs can be split | Read | Half overlap: any 0.45 s event is whole in one window |
| 14 | Default microphone constraints allow noise suppression and gain control, which can remove laughter and rescale loudness | Read | Raw microphone requested; actual settings exported |
| 15 | One inference error disables a model for the session | Read | Three in a row |
| 16 | Startup can wait forever on audio resume; iOS interruptions are not handled | Read | Timeouts, mute and state handlers |
| 17 | Camera frames are counted once per screen refresh | Read | Counted once each |
| 18 | Models are rebuilt on every start | Read | Reused |

## Design

`src/engine/` has no DOM access and runs in Node. `src/app.js` does capture, inference and page wiring.
`src/helpers.js` is the frozen V0.5 reference; the app no longer uses it, the regression tests do.

- **Measurement:** each metric is a value with confidence 0–1, or missing with a reason. Below 0.35 it is withheld.
- **Baseline:** the first 5 seconds. Each metric is ready, unstable or insufficient; tiles show Δ from neutral only when ready.
- **Laughter:** overlapping windows, start/continue thresholds, a threshold that rises for noisy rooms, then face and rhythm evidence listed separately. Speech is also rhythmic, so rhythm alone is weak. Events are always "candidates".

### Signs (subject's point of view)

Yaw + is toward the subject's left. Pitch + is chin up. Roll + is toward the subject's left shoulder, as V0.5 tilt.

### Dashboard events on `document`

| Event | `detail` |
|---|---|
| `ms:row` | `{t, <metric>…, q: {metric: confidence}, why: {metric: reason}}`, about 10 per second. Flat fields are the shared audio and person 1. In group scans `people` holds persons 2-4 in the same shape, each with a `person` number |
| `ms:audio` | `{start, end, score, top, topScore, speech, labels, rhythm, phase}` |
| `ms:calibration` | `{person, metrics: {metric: {status, n, centre, spread, scale}}}`, once per person and again after a restart |
| `ms:state` | `{face, pose, audio, stopped?}` |

A key absent from both a row and its `why` means no new result in that row. Never draw missing data as zero. Metric names, units and digits are in `METRICS` (`src/engine/measurement.js`).

## Group scans (2-4 people)

- Choose the number of people first. Each person ticks their own consent box, any one of them can stop the scan by unticking it, and consent is cleared after every group scan.
- More people in view than agreed: those frames are discarded, and three within 1.5 s stop the scan.
- P1-P4 are positions tracked from frame to frame, left to right in the preview. **There is no face recognition.** Readings are withheld while people overlap. If someone returns while several places are empty, their baseline restarts.
- A person who swaps places out of view, or a stranger who takes an absent person's place, cannot be detected.
- One microphone hears everyone. Laughter belongs to the group; face movement per person is listed beside it and does not prove who laughed.
- The report describes each person separately. It makes no comparison between people and infers nothing about their relationship.
- Expect lower rates and confidence with more people: faces are smaller and models do more work. Range and speed with four real people are untested.

## Remaining weaknesses, in priority order

1. **No real-world validation.** Run guided scans on an iPhone, label laughs independently, and measure precision and recall across people and rooms before trusting any threshold.
2. **Inference runs on the main thread.** Moving it to a Web Worker would remove the remaining stalls, but needs testing on the iOS versions you support.
3. **Third-party scripts at runtime.** Libraries and models load from CDNs with no integrity check. Hosting them with the app would also allow a strict content security policy and offline use.
4. **Vision rows are written at about 10 Hz** while face inference targets 15 Hz, so some face results are not logged.
5. **Behaviour change to review:** a second person is now ignored for up to three detections before the scan stops, where V0.5 stopped on the first. Nothing is measured from those frames, but the microphone stays on for that moment. `PersonGuard({limit: 1})` restores the old behaviour.

## Running the tests

```
npm test                              # engine, no install needed
python3 tests/e2e/smoke.py shots/     # browser, needs Playwright for Python
```
