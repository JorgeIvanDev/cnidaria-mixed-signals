"""Browser smoke test: python3 tests/e2e/smoke.py [screenshot-dir]

Runs the real page in Chromium with fake camera/microphone devices and SYNTHETIC mock models.
It checks capture, scheduling, missing data, privacy stops and export. It does not test model
accuracy, and Chromium is not Safari. Needs: pip install playwright.
"""
import functools, http.server, json, pathlib, sys, threading
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parents[2]
SHOTS = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else None
MOCK = (ROOT / 'tests/e2e/mock-models.mjs').read_text()

class Quiet(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, '.mjs': 'text/javascript'}
    def log_message(self, *a): pass

server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=str(ROOT)))
threading.Thread(target=server.serve_forever, daemon=True).start()
BASE = f'http://127.0.0.1:{server.server_port}'
failures = []
def check(name, ok, info=''):
    print(('PASS ' if ok else 'FAIL ') + name + (f'  [{info}]' if info != '' else ''), flush=True)
    if not ok: failures.append(name)

with sync_playwright() as p:
    browser = p.chromium.launch(args=['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'])
    def open_page(mock=None, init='', offline=False, **ctx):
        c = browser.new_context(accept_downloads=True, **ctx); page = c.new_page(); page.errs = []; page.external = []
        page.on('pageerror', lambda e: page.errs.append(str(e)))
        page.on('request', lambda r: page.external.append(r) if not r.url.startswith((BASE, 'blob:', 'data:')) else None)
        page.add_init_script(f'window.__mock={json.dumps(mock or {})};{init};window.__ev={{}};for(const n of ["row","audio","calibration","state"])document.addEventListener("ms:"+n,()=>__ev[n]=(__ev[n]||0)+1)')
        page.route('https://**/*', lambda r: r.abort() if offline else r.fulfill(body=MOCK.replace("'/tests/", f"'{BASE}/tests/"), content_type='text/javascript', headers={'access-control-allow-origin': '*'}))
        page.goto(BASE + '/src/index.html'); return page
    def start(page, mode=None, people=1):
        if mode: page.click('#' + mode)
        if people > 1: page.click(f'#peopleCount button:nth-child({people})')
        for i in range(1, people + 1):
            if i > 1 and not page.is_disabled('#start'): failures.append('started without everyone agreeing')
            page.check('#consent' + (str(i) if i > 1 else ''))
        page.click('#start'); page.wait_for_function("document.getElementById('status').textContent==='Scan active.'", timeout=30000)
        page.evaluate('window.__t0=performance.now()')
    def export(page):
        with page.expect_download() as d: page.click('#export')
        return json.loads(pathlib.Path(d.value.path()).read_text())
    done = lambda page, ms: page.wait_for_function("document.getElementById('hud').textContent==='OFFLINE'", timeout=ms)

    # 1. Full guided scan on a phone-sized screen
    page = open_page({'throwOnce': True, 'ghost': True, 'faceMs': 12, 'poseMs': 15}, viewport={'width': 390, 'height': 844}, device_scale_factor=2, has_touch=True)
    start(page); page.wait_for_timeout(20000)
    if SHOTS: SHOTS.mkdir(parents=True, exist_ok=True); page.screenshot(path=str(SHOTS / 'phone.png'), full_page=True)
    done(page, 20000); r = export(page); S = {m['key']: m for m in r['people'][0]['summary']}
    check('guided scan completes', r['complete'] and not page.errs, page.errs)
    check('one camera frame is never counted twice', 0 < r['frames']['camera'] <= 30 * 33, r['frames'])
    check('face runs faster than pose', r['frames']['face'] > r['frames']['pose'] > 60, r['performance'])
    check('AudioWorklet capture without gaps', r['capture']['capture'] == 'AudioWorklet' and r['audio']['gaps'] == 0, r['audio'])
    check('half-overlapping audio windows', 45 <= len(r['windows']) <= 62, len(r['windows']))
    check('raw microphone requested', r['capture']['noiseSuppression'] is False and r['capture']['autoGainControl'] is False)
    check('baseline ready for head and mouth', all(r['people'][0]['calibration'][k]['status'] == 'ready' for k in ['headTilt', 'headYaw', 'mouthOpen', 'smile']))
    e = r['events']; check('one laugh event at the right time with face evidence', len(e) == 1 and 14.8 < e[0]['start'] < 16.8 and 23 < e[0]['end'] < 25.5 and e[0]['face'] is True, [(x['start'], x['end'], x['evidence']) for x in e])
    check('hidden heel is missing with a reason', S['leftFoot']['n'] == 0 and S['leftFoot']['missing'].get('joints not visible', 0) > 100, S['leftFoot']['missing'])
    check('vision results are written once', S['headTilt']['n'] <= r['frames']['face'] and S['shoulderTilt']['n'] <= r['frames']['pose'], (S['headTilt']['n'], S['shoulderTilt']['n']))
    check('transient model error survived', r['states']['face'] == 'READY' and any('transient' in x for x in r['errors']))
    check('single ghost frame withheld, scan continues', r['withheldFrames'] == 1)
    check('events published', page.evaluate('__ev.row>200 && __ev.audio>40 && __ev.calibration===1'))
    check('only GET requests leave the page', all(q.method == 'GET' and q.post_data is None for q in page.external), len(page.external))
    # 2. Second scan reuses models
    page.evaluate('window.__mock.ghost=false'); start(page, 'quick'); page.wait_for_timeout(1500); page.click('#stop')
    check('models are reused between scans', page.evaluate('window.__created') == 1)
    check('stop releases the camera', page.evaluate("document.getElementById('v').srcObject===null")); page.context.close()

    # 3. Second person
    page = open_page({'secondPersonAt': 2}); start(page, 'long'); done(page, 6000); r = export(page)
    late = [x for x in r['rows'] if x['t'] > 2.15 and 'headTilt' in x]
    check('second person stops the scan and is not measured', 'second person' in page.text_content('#status') and not late, r['rows'][-1]['t']); page.context.close()

    # 4. Safari-like fallbacks: no AudioWorklet, no requestVideoFrameCallback, no wake lock
    page = open_page({}, 'delete window.AudioWorkletNode;Object.defineProperty(BaseAudioContext.prototype,"audioWorklet",{value:undefined});delete HTMLVideoElement.prototype.requestVideoFrameCallback;Object.defineProperty(navigator,"wakeLock",{value:undefined})')
    start(page, 'quick'); page.wait_for_timeout(5000); page.click('#stop'); r = export(page)
    check('fallback capture works', r['capture']['capture'] == 'ScriptProcessor' and len(r['windows']) >= 6 and r['audio']['gaps'] == 0 and r['frames']['face'] > 30 and not page.errs, (len(r['windows']), r['audio']['gaps'], r['frames'])); page.context.close()

    # 5. Models unreachable
    page = open_page(offline=True); start(page, 'quick'); page.wait_for_timeout(2500); page.click('#stop'); r = export(page)
    check('no models: failures reported, no invented values', set(r['states'].values()) == {'FAILED'} and all('smile' not in x and x['why']['smile'] == 'model unavailable' for x in r['rows']) and any('db' in x for x in r['rows'])); page.context.close()

    # 6. Slow phone: 80 ms per model run
    page = open_page({'faceMs': 80, 'poseMs': 80}); start(page, 'quick'); page.wait_for_timeout(8000); page.click('#stop'); r = export(page); dur = r['rows'][-1]['t']
    duty = (r['frames']['face'] + r['frames']['pose']) * 0.08 / dur
    check('slow models leave time for UI and audio', duty < 0.7 and r['audio']['gaps'] == 0 and len(r['windows']) >= dur / 0.4875 - 4, (round(duty, 2), len(r['windows']), r['performance'])); page.context.close()

    # 7. Face disappears
    page = open_page({'lostFrom': 2}); start(page, 'quick'); page.wait_for_timeout(4500)
    check('lost face shows a dash and the reason', page.text_content('#headTilt') == '—' and 'no face' in page.inner_text('[data-metric=headTilt]')); page.uncheck('#consent')
    check('withdrawing consent stops capture', 'Consent withdrawn' in page.text_content('#status')); page.context.close()

    # 8. Four people, one laughs, each turned a different way
    four = [{'x': 0.86, 'yaw': 10}, {'x': 0.62, 'yaw': -10, 'laughs': True}, {'x': 0.38, 'yaw': 20}, {'x': 0.14, 'yaw': -20}]
    page = open_page({'group': four}, viewport={'width': 390, 'height': 844}, device_scale_factor=2, has_touch=True); start(page, people=4); page.wait_for_timeout(18000)
    page.click('#personTabs button:nth-child(2)'); page.wait_for_timeout(700)
    check('person tabs switch the tiles', page.text_content('#headYaw') == '-10', page.text_content('#headYaw'))
    if SHOTS: page.screenshot(path=str(SHOTS / 'group.png'), full_page=True)
    done(page, 20000); r = export(page); P = r['people']; yaw = [next(m for m in p['summary'] if m['key'] == 'headYaw') for p in P]
    check('four people keep their own measurements', [round(y['median']) for y in yaw] == [10, -10, 20, -20] and all(y['spread'] < 1 and y['n'] > 150 for y in yaw), [(y['median'], y['spread'], y['n']) for y in yaw])
    check('each person has a body and a baseline', all(next(m for m in p['summary'] if m['key'] == 'shoulderTilt')['n'] > 60 and p['calibration']['mouthOpen']['status'] == 'ready' for p in P))
    e = r['events']; check('group laugh shows who moved', len(e) == 1 and [x['face'] for x in e[0]['people']] == [False, True, False, False], [x['face'] for x in e[0]['people']] if e else e)
    check('models look for one more than agreed', page.evaluate('__opts.face') == 5 and page.evaluate('__opts.pose') == 5)
    check('group scan has no errors', not page.errs and r['withheldFrames'] == 0, page.errs)
    check('consent is cleared after a group scan', page.is_disabled('#start') and not page.is_checked('#consent')); page.context.close()

    # 9. Third person walks into a scan agreed for two
    page = open_page({'group': [{'x': 0.8}, {'x': 0.5}, {'x': 0.2, 'from': 2}]}); start(page, 'quick', 2); done(page, 6000); r = export(page); last = r['rows'][-1]
    check('uninvited person stops a group scan', 'More people in view' in page.text_content('#status') and 1.9 < last['t'] < 3 and not [x for x in r['rows'] if x['t'] > 2.15 and ('headYaw' in x or 'headYaw' in x['people'][0])], last['t']); page.context.close()

    # 10. One person of two leaves, then withdraws consent
    page = open_page({'group': [{'x': 0.75, 'until': 2}, {'x': 0.25}]}); start(page, 'quick', 2); page.wait_for_timeout(3500)
    check('one person leaving does not affect the other', page.text_content('#headYaw') == '—' and (page.click('#personTabs button:nth-child(2)') or page.wait_for_timeout(600) or page.text_content('#headYaw') == '0'))
    page.uncheck('#consent2'); check('any one person can stop the scan', 'Consent withdrawn' in page.text_content('#status')); page.context.close()

    if SHOTS:
        page = open_page({}, viewport={'width': 1280, 'height': 900}); start(page, 'quick'); page.wait_for_timeout(8000); page.screenshot(path=str(SHOTS / 'desktop.png'), full_page=True)
    browser.close()
print('\n' + (f'{len(failures)} FAILED' if failures else 'ALL PASSED')); sys.exit(bool(failures))
