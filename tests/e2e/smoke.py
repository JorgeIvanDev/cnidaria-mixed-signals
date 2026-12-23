"""End-to-end test of the real page with a drawn scene as camera and generated sound as microphone.

  python3 tests/e2e/smoke.py [--engine chromium|webkit] [--real] [--shots DIR]

Default: mock models that must find the drawn heads in the pixels. --real: the actual MediaPipe models (needs internet).
Neither uses real people, and desktop WebKit is close to Safari but is not an iPhone. Needs: pip install playwright.
"""
import argparse, functools, http.server, json, pathlib, sys, threading
from playwright.sync_api import sync_playwright
a = argparse.ArgumentParser(); a.add_argument('--engine', default='chromium'); a.add_argument('--real', action='store_true'); a.add_argument('--shots'); a = a.parse_args()
ROOT = pathlib.Path(__file__).resolve().parents[2]; SHOTS = pathlib.Path(a.shots) if a.shots else None; MOCK = (ROOT / 'tests/e2e/mock-models.mjs').read_text()
class Quiet(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, '.mjs': 'text/javascript'}
    def end_headers(self): self.send_header('Access-Control-Allow-Origin', '*'); super().end_headers()
    def log_message(self, *x): pass
server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=str(ROOT))); threading.Thread(target=server.serve_forever, daemon=True).start(); BASE = f'http://127.0.0.1:{server.server_port}'
failures = []
def check(name, ok, info=''):
    print(('PASS ' if ok else 'FAIL ') + name + (f'  [{info}]' if info != '' else ''), flush=True)
    if not ok: failures.append(name)
med = lambda x: sorted(x)[len(x) // 2] if x else None
def metric(person, key): return next(m for m in person['summary'] if m['key'] == key)

with sync_playwright() as p:
    args = ['--autoplay-policy=no-user-gesture-required', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] if a.engine == 'chromium' else []
    browser = getattr(p, a.engine).launch(args=args)
    def open_page(people, mock=None, init='', offline=False, size=(1280, 720), **ctx):
        c = browser.new_context(accept_downloads=True, **ctx); page = c.new_page(); page.errs = []; page.external = []
        page.on('pageerror', lambda e: page.errs.append(str(e))); c.on('request', lambda r: page.external.append(r) if not r.url.startswith((BASE, 'blob:', 'data:')) else None)
        page.add_init_script(f'window.__scene={json.dumps({"people": people, "w": size[0], "h": size[1]})};{init};window.__ev={{}};for(const n of ["row","audio","calibration","state"])document.addEventListener("ms:"+n,()=>__ev[n]=(__ev[n]||0)+1)')
        if not a.real: c.route('https://**/*', lambda r: r.abort() if offline else r.fulfill(body=MOCK.replace('BASE', BASE).replace('CONFIG', json.dumps(mock or {})), content_type='text/javascript', headers={'access-control-allow-origin': '*'}))
        page.goto(BASE + '/src/index.html'); page.evaluate(f"import('{BASE}/tests/e2e/scene.js')"); return page
    def start(page, mode=None, people=1):
        if mode: page.click('#' + mode)
        if people > 1: page.click(f'#peopleCount button:nth-child({people})')
        for i in range(1, people + 1):
            if i > 1 and not page.is_disabled('#start'): failures.append('started without everyone agreeing')
            page.check('#consent' + (str(i) if i > 1 else ''))
        page.evaluate("window.__t0=0;new MutationObserver((_,o)=>{if(document.getElementById('status').textContent==='Scan active.'){window.__t0=performance.now();o.disconnect()}}).observe(document.getElementById('status'),{childList:true,characterData:true,subtree:true})")
        page.click('#start'); page.wait_for_function("window.__t0>0", timeout=90000)
    def export(page):
        with page.expect_download() as d: page.click('#export')
        return json.loads(pathlib.Path(d.value.path()).read_text())
    done = lambda page, ms: page.wait_for_function("document.getElementById('hud').textContent==='OFFLINE'", timeout=ms)
    def shot(page, name):
        if SHOTS: SHOTS.mkdir(parents=True, exist_ok=True); page.screenshot(path=str(SHOTS / f'{name}-{a.engine}{"-real" if a.real else ""}.png'), full_page=True)
    PHONE = dict(viewport={'width': 390, 'height': 844}, device_scale_factor=2, has_touch=True)

    # 1. Full guided scan, one person at arm's length to mid distance
    page = open_page([{'x': 0.5, 'y': 0.3, 'h': 900, 'talks': True, 'laughs': True}], {'throwOnce': True, 'ghost': True, 'faceMs': 12, 'poseMs': 15}, **PHONE)
    start(page); page.wait_for_timeout(20000); shot(page, 'solo'); done(page, 30000); r = export(page); P = r['people'][0]
    print('     ', r['performance'], r['frames'], 'clock', r['frameClock'], r['capture'], r['errors'][:3])
    check('guided scan completes', r['complete'] and not page.errs, page.errs)
    check('vision runs in the background', r['capture']['vision'] == 'worker', r['capture'])
    check('head tilt matches the drawing', metric(P, 'headTilt')['median'] is not None and abs(metric(P, 'headTilt')['median'] - 10) < 2.5, metric(P, 'headTilt'))
    check('baseline ready', all(P['calibration'][k]['status'] == 'ready' for k in ['headTilt', 'headYaw', 'mouthOpen']), {k: v['status'] for k, v in P['calibration'].items()})
    check('room noise learned', r['audio']['noiseLearned']); check('audio without gaps', r['audio']['gaps'] == 0 and len(r['windows']) >= 45, (r['audio'], len(r['windows'])))
    lag = P['mouthToSound']; check('mouth and sound line up on one clock', lag is not None and abs(lag['seconds']) < 0.12, lag)
    check('vision results are written once', metric(P, 'headTilt')['n'] <= r['frames']['face']); check('raw microphone requested', page.evaluate('__asked.audio.noiseSuppression===false'))
    check('only GET requests leave the page', all(q.method == 'GET' and q.post_data is None for q in page.external), len(page.external))
    if not a.real:
        e = r['events']; check('one laugh found; the cough is not one', len(e) == 1 and 15.5 < e[0]['start'] < 17.6 and 23 < e[0]['end'] < 25.2 and e[0]['face'] is True, [(x['start'], x['end'], x['evidence']) for x in e])
        check('transient model error survived', r['states']['face'] == 'READY' and any('transient' in x for x in r['errors'])); check('single ghost withheld, scan continues', r['withheldFrames'] == 1, r['withheldFrames'])
        check('one frame is never counted twice', 0 < r['frames']['camera'] <= 31 * 32, r['frames'])
        start(page, 'quick'); page.wait_for_timeout(1500); page.click('#stop'); check('models are reused between scans', page.evaluate('window.__created') == 1); check('stop releases the camera', page.evaluate("document.getElementById('v').srcObject===null"))
    page.context.close()

    # 2. Distance: one standing person, progressively smaller. V0.7 found none of these faces.
    for h in (640, 480, 360):
        page = open_page([{'x': 0.7, 'y': 0.25, 'h': h}]); start(page, 'quick'); page.wait_for_timeout(9000 if a.real else 5000); page.click('#stop'); r = export(page); m = metric(r['people'][0], 'headTilt')
        check(f'face {round(h / 7.5 * 0.78)} px wide is measured', m['n'] > 15 and abs(m['median'] - 10) < 4, (m['n'], m['median'], m['confidence'], metric(r['people'][0], 'irisOffset')['missing'])); page.context.close()

    # 3. Four standing people, one laughs. Tilts are 10, -10, 20, -20 by drawing, so any mix-up shows.
    four = [{'x': 0.86}, {'x': 0.62, 'laughs': True}, {'x': 0.38}, {'x': 0.14}]
    page = open_page(four, **PHONE); start(page, people=4); page.wait_for_timeout(18000); page.click('#personTabs button:nth-child(2)'); page.wait_for_timeout(700); tab = page.text_content('#headTilt'); shot(page, 'group'); done(page, 30000); r = export(page)
    T = [metric(x, 'headTilt') for x in r['people']]; print('     ', r['performance'], r['frames'], 'withheld', r['withheldFrames'], r['errors'][:3])
    check('four people keep their own measurements', all(t['median'] is not None and abs(t['median'] - w) < 4 and t['spread'] < 4 and t['n'] > 15 for t, w in zip(T, (10, -10, 20, -20))), [(t['median'], t['spread'], t['n']) for t in T])
    wrong = sum(1 for row in r['rows'] for q in [row, *row.get('people', [])] if 'headTilt' in q and abs(q['headTilt'] - [10, -10, 20, -20][q.get('person', 1) - 1]) > 8)
    check('no single reading landed on the wrong person', wrong == 0, wrong); check('person tabs switch the tiles', tab not in ('—', None) and abs(int(tab) + 10) < 4, tab)
    if not a.real: e = r['events']; check('group laugh shows who moved', len(e) == 1 and [x['face'] for x in e[0]['people']] == [False, True, False, False], [x['face'] for x in e[0]['people']] if e else e)
    check('group scan has no errors', not page.errs and r['withheldFrames'] == 0, (page.errs, r['withheldFrames'])); check('consent is cleared after a group scan', page.is_disabled('#start') and not page.is_checked('#consent')); page.context.close()

    # 4. Two people cross. Readings stop while they overlap; afterwards both are flagged, because they may have swapped.
    page = open_page([{'x': 0.7, 'move': [6, 10, 0.3]}, {'x': 0.3, 'move': [6, 10, 0.7]}]); start(page, 'quick', 2); page.wait_for_timeout(13500); page.click('#stop'); r = export(page)
    check('crossing people are flagged, not silently mixed', all(x['possibleSwaps'] and x['overlappingFrames'] > 0 for x in r['people']), [(x['possibleSwaps'], x['overlappingFrames']) for x in r['people']])
    early = [q['headTilt'] for q in r['rows'] if q['t'] < 6 and 'headTilt' in q]; check('readings before the crossing are right', early and abs(med(early) - 10) < 4, med(early)); page.context.close()

    # 5. A third person walks into a scan agreed for two
    page = open_page([{'x': 0.8}, {'x': 0.5}, {'x': 0.2, 'from': 3}]); start(page, 'quick', 2); done(page, 15000); r = export(page); last = r['rows'][-1]['t']
    check('uninvited person stops a group scan', 'More people in view' in page.text_content('#status') and 2.9 < last < 8, last); page.context.close()
    # 6. A second person in a solo scan
    page = open_page([{'x': 0.65}, {'x': 0.3, 'from': 3}]); start(page, 'quick'); done(page, 15000); r = export(page); last = r['rows'][-1]['t']
    check('second person stops a solo scan', 'second person' in page.text_content('#status') and 2.9 < last < 8, last); page.context.close()
    # 7. One of two leaves; then consent is withdrawn
    page = open_page([{'x': 0.75, 'until': 4}, {'x': 0.25}]); start(page, 'quick', 2); page.wait_for_timeout(6500); gone = page.text_content('#headTilt'); page.click('#personTabs button:nth-child(2)'); page.wait_for_timeout(700); other = page.text_content('#headTilt')
    check('one person leaving does not affect the other', gone == '—' and other != '—' and abs(int(other) + 10) < 4, (gone, other)); page.uncheck('#consent2'); check('any one person can stop the scan', 'Consent withdrawn' in page.text_content('#status')); page.context.close()
    # 8. Portrait phone camera
    page = open_page([{'x': 0.5, 'y': 0.3, 'h': 700}], size=(720, 1280)); start(page, 'quick'); page.wait_for_timeout(7000 if a.real else 4000); page.click('#stop'); r = export(page); m = metric(r['people'][0], 'headTilt')
    check('portrait camera works', m['n'] > 10 and abs(m['median'] - 10) < 4, (m['n'], m['median'])); page.context.close()

    # 9. Older-browser fallbacks: no worklet, frame callback, wake lock or OffscreenCanvas
    OLD = 'delete window.AudioWorkletNode;Object.defineProperty(BaseAudioContext.prototype,"audioWorklet",{value:undefined});delete HTMLVideoElement.prototype.requestVideoFrameCallback;Object.defineProperty(navigator,"wakeLock",{value:undefined});delete window.OffscreenCanvas'
    page = open_page([{'x': 0.5}], init=OLD); start(page, 'quick'); page.wait_for_timeout(9000 if a.real else 5000); page.click('#stop'); r = export(page)
    check('fallback capture and main-thread vision work', r['capture']['capture'] == 'ScriptProcessor' and r['capture']['vision'] == 'main' and len(r['windows']) >= 6 and r['audio']['gaps'] == 0 and metric(r['people'][0], 'headTilt')['n'] > 10 and not page.errs, (r['capture'], len(r['windows']), r['audio']['gaps'], r['frames'], page.errs)); page.context.close()
    if not a.real:
        page = open_page([{'x': 0.5}], {'noWorker': True}); start(page, 'quick'); page.wait_for_timeout(3000); page.click('#stop'); r = export(page)
        check('worker that cannot run the models falls back', r['capture']['vision'] == 'main' and metric(r['people'][0], 'headTilt')['n'] > 10, r['capture']); page.context.close()
        page = open_page([{'x': 0.5}], offline=True); start(page, 'quick'); page.wait_for_timeout(2500); page.click('#stop'); r = export(page)
        check('no models: failures reported, no invented values', set(r['states'].values()) == {'FAILED'} and all('smile' not in x and x['why']['smile'] == 'model unavailable' for x in r['rows']) and any('db' in x for x in r['rows'])); page.context.close()
        page = open_page([{'x': 0.5}], {'faceMs': 80, 'poseMs': 80}); start(page, 'quick'); page.evaluate("window.__slow=0;let l=performance.now();(function f(){const n=performance.now();if(n-l>60)window.__slow++;l=n;requestAnimationFrame(f)})()"); page.wait_for_timeout(8000); slow = page.evaluate('window.__slow'); page.click('#stop'); r = export(page)
        check('slow models do not freeze the page', slow <= 6 and r['audio']['gaps'] == 0, (slow, r['performance'])); page.context.close()
    if SHOTS: page = open_page([{'x': 0.5, 'y': 0.35, 'h': 1100}], viewport={'width': 1280, 'height': 900}); start(page, 'quick'); page.wait_for_timeout(8000); shot(page, 'desktop')
    browser.close()
print('\n' + (f'{len(failures)} FAILED: {failures}' if failures else 'ALL PASSED')); sys.exit(bool(failures))
