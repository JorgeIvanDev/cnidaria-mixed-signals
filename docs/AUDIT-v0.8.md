# V0.8 engine audit

V0.8 changes how the engine works, not how it looks. This file lists what was wrong, how that was shown, what changed, what the dashboard needs to know, and what is still unproven.

## What the results rest on

| Checked with | Where | Shows |
|---|---|---|
| Unit tests and simulated scans | Node | The maths, the tracker and the timing are right for invented people |
| The real page with stand-in models | Chromium, WebKit on Linux | Camera, microphone, buttons, fallbacks and reports work |
| The real page with the **actual** MediaPipe models on drawn people | Chromium and WebKit on Linux; WebKit on macOS with a slightly older engine | The models find small faces, several people and dark pictures as the engine expects |
| The actual sound model on labelled recordings | Chromium | How many real laughs are found, and how often speech is mistaken for one |

**Not checked:** any real person in front of the camera, and any iPhone. WebKit on a computer is close to Safari but is not Safari on a phone. No confidence limit or laughter threshold has been validated on people.

## Weaknesses found, and what changed

"V0.7" rows were in the released engine. "Draft" rows were mistakes in V0.8 itself that its tests caught.

| # | Weakness | How it was shown | Now |
|---|---|---|---|
| 1 | V0.7: group scans found no faces when people stood back. The face model shrinks the whole picture, so faces of 100 px and less in a 1280×720 frame are lost | Actual model: four standing people, 4 bodies, 0 faces | Each face gets its own crop, aimed with the body. Found down to 37 px in full scans, 18 px in single pictures |
| 2 | V0.7: people were mixed up without any warning when they moved past each other | Simulation: 19, 37 and 46% of readings went to the wrong person with 2, 3 and 4 people walking about, on the same scenes as the V0.8 figures below | Every way to explain the picture is weighed, and clothing is compared all the time, so a swap that nobody noticed is still caught. In doubt, readings are withheld or marked `unsure` and left out of summaries |
| 3 | Draft: two people in the same shirts swapped places, and the engine called its wrong answer settled | Actual models on macOS: 20 wrong readings each. Simulation found two causes, light from one side and a neighbour's bare arm covering the chest: up to 9.6% silently wrong. A later macOS recording did show an arm read as clothes | 0.1% or less on fresh simulated scenes. Brightness counts only beyond what a window explains, clothes must differ clearly, and covered chests are not sampled |
| 4 | V0.7: the head matrix assumes a face in the middle of the picture | Actual model: a frontal face near the edge read as turned 9° | Angles come from the face points, relative to the line to the lens: 0.3° |
| 5 | V0.7: sound and picture had separate clocks | Read, then measured | Rows carry the time the picture was taken, and sound is read for that same moment. What is left between mouth and sound is measured in every scan with speech and reported, not corrected (table below) |
| 6 | V0.7: vision ran on the page and competed with everything else | Actual models | It runs in the background where the browser can, and then measures everyone from the same picture. On the page it takes turns. In 30 s, four people got 114 readings each in the background and 43 on the page |
| 7 | V0.7: the camera can freeze while the scan goes on, measuring nothing and blaming "no face" | WebKit on Linux did it by itself: 6 of 25 test scans stopped after their first picture | Pictures must be flowing before the clock starts. A freeze is noticed after 1.5 s, the camera is reconnected, no old picture is measured, and the lost time is reported |
| 8 | V0.7: the scan clock started after 25 s even if models were still downloading, so the neutral baseline could be missing | Read, reproduced with a slow download | The clock waits, with progress on screen, for at most 90 s |
| 9 | V0.7: dark, grainy pictures give confident nonsense: iris offset and mouth opening at half their size, nod shifted by up to 5° | Actual model on dark drawings of faces 67 px wide and less | Picture clarity is measured. Fine detail of small faces is withheld with "too dark or grainy", and the person is told to add light. Brightness alone is not used: it would mark down people with darker skin |
| 10 | V0.7: iris readings were refused at sizes where they are still good | Actual model: 15 px eyes read no worse than 44 px ones | Measured from about 13 px, with moderate confidence |
| 11 | V0.7: quiet giggles were lost in room noise | Labelled recordings: 11% found | 46% found. The steady noise of the first quiet seconds is learned and removed |
| 12 | V0.7: "rhythm" was offered as evidence of laughter | Labelled recordings: barely better than a coin toss | Removed. A louder cough, sneeze or cry now overrules a weak laugh |
| 13 | Draft: phones without graphics in background workers (before iOS 17) loaded all models twice | Read | Asked first, so nothing is downloaded in vain. No WebGL at all (Lockdown Mode) is said plainly |
| 14 | Draft: on a slow phone with four people, one missed look made someone "gone" for seconds. One person got 13 readings while another got 34 | Actual models in WebKit, then simulation | How long someone counts as present follows the pace of the device: 43 to 49 readings each. People who sit still are no longer suspected of trading chairs between two looks |
| 15 | Draft: two people swapped places in a moment no picture showed, and nobody noticed although they wore different clothes | Actual models on macOS: 1 wrong reading of 97. The same scene replayed 600 times in simulation: 18 wrong readings | 1 wrong reading in 39,761. Clothing is compared all the time, not only when there is already a doubt, and a doubt now reaches back to the readings just before it |
| 16 | V0.7: mock models in the tests hid 1, because they "found" people whatever the picture showed | Read | They now have to find the drawn heads in the pixels, and the same tests also run with the actual models |

Two ideas were tried and **dropped because the data said no**: amplifying quiet sound before the model (found 2% instead of 10% when the room was noisy), and rhythm as evidence.

## Results

### Laughter (328 laughs, 745 windows of speech from 26 readers, 972 other sounds)

| Recording | V0.7 found | V0.8 found | Speech mistaken | Other sounds mistaken |
|---|---|---|---|---|
| As recorded | 55.8% | **64.9%** | 0% | 7.6% → 4.1% |
| Quiet, with room noise | 11.0% | **45.7%** | 0% | 2.5% → 3.1% |
| Very quiet, with room noise | 9.8% | **22.6%** | 0% | 1.3% → 0.9% |

The speech is people reading aloud. Lively conversation is harder, so expect some false hits there. Most very quiet giggles are still missed.

### Several people (150 simulated scenes per number, not used for tuning; uneven light, covered chests)

| Scene | Usable readings, 2 / 3 / 4 people | On a slow phone (5 looks a second in all) |
|---|---|---|
| Sitting 1.5 face widths apart | 100 / 100 / 100% | 98 / 83 / 72% |
| Sitting 1.1 face widths apart | 99 / 98 / 95% | 78 / 39 / 21% |
| Cheek to cheek, 0.8 face widths | 48 / 35 / 30% | 38 / 16 / 8% |
| Walking around and past each other | 66 / 26 / 11% | 40 / 13 / 8% |
| The same, all dressed alike | 42 / 17 / 10% | 19 / 9 / 8% |

Readings given to the wrong person without a warning, 2 / 3 / 4 people walking about: 0.02 / 0 / 0% (V0.7 on the same scenes: 19 / 37 / 46%). In no scene more than 0.1% at normal speed, or 0.21% on a slow phone. No scan was stopped by mistake.

Sit side by side with a little space and group scans work well. Walking about costs readings, on purpose: a missing value is better than someone else's.

### Drawn people, actual models

| | Drawn | Chromium | WebKit, Linux | WebKit, macOS (older engine) |
|---|---|---|---|---|
| Head tilt, close by | 10° | 9.9° | 9.9° | 10.0° |
| Head tilt, face 67 / 50 / 37 px wide | 10° | 9.9 / 10.0 / 9.8° | 9.8 / 10.0 / 10.0° | 9.9 / 10.3 / 9.8° |
| Four people at once, head tilt | 10, -10, 20, -20° | 9.7, -9.7, 20.2, -20.0° | 9.9, -9.9, 19.8, -20.0° | 9.8, -9.9, 20.2, -19.9° |
| Four people, readings each in 30 s | – | 114 | 43 | 121 |
| Readings on the wrong person | 0 | 0 | 0 | 0 in five runs, 1 in a sixth |
| Mouth opening, face 67 px wide, light / dark | the same | 0.30 / withheld | 0.30 / withheld but for 2 readings | 0.30 / withheld in one run, 13 readings let through in another |
| Head tilt in the dark, face 67 px wide | 10° | 9.7° | 10.1° | 9.4° |
| Sound compared with the mouth | together | 25 ms late | 123 ms late | 3 ms late |
| Lost sound | – | none | none | none |
| Vision ran | – | in the background | on the page | in the background |

Chromium and WebKit on Linux ran commit 373852e and passed all 36 checks. macOS ran the engine of commit a37455e. It passed everything at first, but one of six runs put a reading on the wrong person and let dark mouth readings through. Both were traced and fixed (weaknesses 9 and 15). No macOS machine has been free since, so those fixes have not run there.

## For the dashboard

Listen on `document`. Metric names, units and digits are in `METRICS` (`src/engine/measurement.js`).

| Event | `detail` | Changed since V0.7 |
|---|---|---|
| `ms:row` | `{t, <metric>…, q, why, bodyT?, unsure?, people?}` | `t` is when the picture was taken. Up to 15 per second. `bodyT`: the frame behind the body readings. `unsure: true`: could be another person, so leave it out of anything you summarise |
| `ms:audio` | `{start, end, score, top, topScore, speech, labels, phase, rival, cleaned}` | `rhythm` is gone. `rival`: strongest sound that is easily mistaken for a laugh. `cleaned`: room noise was removed |
| `ms:calibration` | `{person, metrics: {metric: {status, n, centre, spread, scale}}}` | New status `drifting`: moved steadily during the baseline |
| `ms:identity` | `{person, from, until, settled, swapped}` | New. A period in which it was unclear who was who. `from` can lie before the doubt was noticed: rows already sent since then get `unsure: true` afterwards, so if you copy rows, mark that person's from `from` on as well |
| `ms:state` | `{face, pose, audio, stopped?}` | – |

- Dispatch `ms:recalibrate` on `document` to offer a "set neutral now" button.
- New reasons in `why`: `camera frozen`, `too dark or grainy`, `checking who is who`, `people overlapping`, `tracking jump`, `no audio for this moment`.
- `#status` now also carries advice, such as "Leave a little space between you" or "More light on the face gives finer readings". Please keep it visible.
- The default laughter threshold is 0.02.
- The exported file adds, per person, `doubts`, `unsureRows`, `withheldResults`, `mouthToSound` and `pictureClarity`; and `ownMarks`, which compares detected laughs with the ones people marked themselves.
- `src/index.html` is untouched and still says V0.5 in its header.

## Privacy and consent

- Every person ticks their own box, anyone can stop the scan by unticking it, and consent is cleared after each group scan.
- One person more than agreed: those pictures are discarded, and three such results within three seconds stop the scan.
- People are told apart by position, movement and clothing colour, kept in memory for that scan only and never exported. There is no face recognition.
- The tests check that the page only ever sends GET requests, for the libraries and models. Pictures and sound stay on the device.

## What is still weak, most important first

1. **No real people.** Run the guided scan on an iPhone, press "I laughed" for every laugh, and look at the comparison in the report. A few of those say more than all the simulations.
2. **Slow phones with three or four people** sitting close still lose most readings. Two people, or a little more space, work far better.
3. **Libraries and models come from other servers with no check that they are the expected files.** Hosting them with the app would close that, allow offline use, and make a strict content security policy possible.
4. **Very quiet giggles** are mostly missed. Better needs a model trained for them, or an agreed and tested way to combine sound with the face.
5. **One microphone.** Laughter in a group belongs to the group. A moving face is listed beside it and proves nothing about who laughed.
6. **People who swap places out of sight in the same clothes** cannot be told apart. Their readings stay marked `unsure` to the end.
7. **Bodies** are found from about 340 px high in a 720 px picture. Further away, only the face is measured.
8. **Out-of-focus pictures** are not recognised as such. On drawn faces of 40 px and less, blur shrank the mouth opening by a third.
9. **Browsers without background graphics** (before iOS 17) still run vision on the page, at a lower rate.

## Running the tests

```
npm test                                          # engine, nothing to install
python3 tests/e2e/smoke.py [--engine webkit]      # the page with stand-in models; needs Playwright for Python
python3 tests/e2e/smoke.py --real                 # the page with the actual models; needs internet
python3 tests/e2e/lab.py [chromium|webkit]        # model experiments, also at /lab.html on any device, no camera needed
python3 tests/e2e/bench.py                        # laughter benchmark; downloads labelled recordings
```
