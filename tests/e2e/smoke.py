"""End-to-end test of the real page with a drawn scene as camera and generated sound as microphone.

  python3 tests/e2e/smoke.py [--engine chromium|webkit] [--real] [--only solo,group] [--shots DIR]

Default: mock models that must find the drawn heads in the pixels. --real: the actual MediaPipe models (needs internet).
Neither uses real people, and desktop WebKit is close to Safari but is not an iPhone. Needs: pip install playwright.
"""
import argparse, functools, http.server, json, pathlib, sys, threading, time
from playwright.sync_api import sync_playwright

cli = argparse.ArgumentParser()
cli.add_argument('--engine', default='chromium'); cli.add_argument('--real', action='store_true'); cli.add_argument('--shots'); cli.add_argument('--only', default=''); cli.add_argument('--args', help='browser flags, replacing the defaults')
cli = cli.parse_args()
ROOT = pathlib.Path(__file__).resolve().parents[2]
SHOTS = pathlib.Path(cli.shots) if cli.shots else None
MOCK = (ROOT / 'tests/e2e/mock-models.mjs').read_text()
REAL = cli.real

class Quiet(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, '.mjs': 'text/javascript'}
    def end_headers(self): self.send_header('Access-Control-Allow-Origin', '*'); super().end_headers()
    def log_message(self, *x): pass
server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=str(ROOT)))
threading.Thread(target=server.serve_forever, daemon=True).start()
BASE = f'http://127.0.0.1:{server.server_port}'

failures, pages, scenarios = [], [], []
def check(name, ok, info=''):
    print(('PASS ' if ok else 'FAIL ') + name + (f'  [{info}]' if info != '' else ''), flush=True)
    if not ok: failures.append(name)
def scenario(name, only=None): # only: 'mock' or 'real'
    def add(f): scenarios.append((name, only, f)); return f
    return add
med = lambda x: sorted(x)[len(x) // 2] if x else None
def metric(person, key): return next(m for m in person['summary'] if m['key'] == key)
def close_to(value, target, tolerance): return value is not None and abs(value - target) <= tolerance
PHONE = dict(viewport={'width': 390, 'height': 844}, device_scale_factor=2, has_touch=True)
# Software WebGL for the models, and ordinary software drawing for everything else.
FLAGS = cli.args.split() if cli.args is not None else ['--enable-unsafe-swiftshader']

def open_page(people, mock=None, init='', offline=False, size=(1280, 720), freeze=None, dark=None, needs_gl=False, **ctx):
    c = browser.new_context(accept_downloads=True, **ctx); page = c.new_page(); pages.append(page); page.errs = []; page.external = []
    page.on('pageerror', lambda e: page.errs.append(str(e)))
    c.on('request', lambda r: page.external.append(r) if not r.url.startswith((BASE, 'blob:', 'data:')) else None)
    # The whole mediaDevices object is replaced before the page runs. WebKit can drop properties added to the real one,
    # and then the app asks for a real camera.
    page.add_init_script(f'{{const d={{getUserMedia:w=>import("{BASE}/tests/e2e/scene.js").then(m=>m.camera(w))}};window.__devices=d;Object.defineProperty(Navigator.prototype,"mediaDevices",{{get:()=>d,configurable:true}})}}')
    page.add_init_script(f'window.__scene={json.dumps({"people": people, "w": size[0], "h": size[1], "freeze": freeze, "dark": dark})};{init};window.__ev={{}};for(const n of ["row","audio","calibration","state"])document.addEventListener("ms:"+n,()=>__ev[n]=(__ev[n]||0)+1)')
    if not REAL:
        body = MOCK.replace('BASE', BASE).replace('CONFIG', json.dumps(mock or {}))
        c.route('https://**/*', lambda r: r.abort() if offline else r.fulfill(body=body, content_type='text/javascript', headers={'access-control-allow-origin': '*'}))
        # The mock models draw nothing, so background vision can be tested even in WebKit on Linux, which has no WebGL in workers.
        if not needs_gl: c.route('**/vision-core.js', lambda r: r.fulfill(body=(ROOT / 'src/vision-core.js').read_text().replace('    needWebGL();\n', ''), content_type='text/javascript'))
    page.goto(BASE + '/src/index.html'); return page
def start(page, mode=None, people=1):
    if mode: page.click('#' + mode)
    if people > 1: page.click(f'#peopleCount button:nth-child({people})')
    for i in range(1, people + 1):
        if i > 1 and not page.is_disabled('#start'): failures.append('started without everyone agreeing')
        page.check('#consent' + (str(i) if i > 1 else ''))
    # The scene's clock starts with the scan, so scripted events happen at known scan times.
    page.evaluate("window.__t0=0;new MutationObserver((_,o)=>{if(document.getElementById('status').textContent==='Scan active.'){window.__t0=performance.now();o.disconnect()}}).observe(document.getElementById('status'),{childList:true,characterData:true,subtree:true})")
    began = time.time(); page.click('#start'); page.wait_for_function("window.__t0>0||document.getElementById('status').textContent.startsWith('Unable')", timeout=120000)
    if not page.evaluate('window.__t0>0'): raise Exception('the scan did not start: ' + page.text_content('#log') + ' · fake camera asked: ' + str(page.evaluate('!!window.__asked')) + ' · in place: ' + str(page.evaluate('navigator.mediaDevices===window.__devices')))
    page.loaded = round(time.time() - began, 1)
def export(page):
    with page.expect_download() as d: page.click('#export')
    return json.loads(pathlib.Path(d.value.path()).read_text())
def scan(page, seconds, mode='quick', people=1): start(page, mode, people); page.wait_for_timeout(seconds * 1000); page.click('#stop'); return export(page)
def done(page, seconds): page.wait_for_function("document.getElementById('hud').textContent==='OFFLINE'", timeout=seconds * 1000)
def shot(page, name):
    if SHOTS and cli.engine == 'chromium': # WebKit's test build can freeze when photographed during a scan
        SHOTS.mkdir(parents=True, exist_ok=True); page.screenshot(path=str(SHOTS / f'{name}-{cli.engine}{"-real" if REAL else ""}.png'), full_page=True)
def facts(page, r): print(f"      models ready in {page.loaded} s · {r['capture']} · {r['performance']} · {r['frames']} · frame clock {r['frameClock']} · withheld {r['withheldFrames']} · {r['errors'][:3]}", flush=True)

@scenario('solo')
def solo():
    page = open_page([{'x': 0.5, 'y': 0.3, 'h': 900, 'talks': True, 'laughs': True}], {'throwOnce': True, 'ghost': True, 'faceMs': 12, 'poseMs': 15}, **PHONE)
    start(page); page.wait_for_timeout(20000); shot(page, 'solo'); done(page, 30); r = export(page); P = r['people'][0]; facts(page, r)
    check('guided scan completes', r['complete'] and not page.errs, page.errs)
    # Desktop WebKit on Linux has no WebGL inside workers, so there the real models must fall back to the page.
    check('vision runs in the background', r['capture'].get('vision') == 'worker' or (REAL and cli.engine == 'webkit' and sys.platform == 'linux'), r['capture'])
    check('picture clarity is measured', (P['pictureClarity'] or 0) > 15, P['pictureClarity'])
    check('head tilt matches the drawing', close_to(metric(P, 'headTilt')['median'], 10, 2.5), metric(P, 'headTilt'))
    check('baseline ready', all(P['calibration'][k]['status'] == 'ready' for k in ['headTilt', 'headYaw', 'mouthOpen']), {k: v['status'] for k, v in P['calibration'].items()})
    check('room noise learned', r['audio']['noiseLearned'])
    check('audio without gaps', r['audio']['gaps'] == 0 and len(r['windows']) >= 45, (r['audio'], len(r['windows'])))
    lag = P['mouthToSound']; check('mouth and sound line up on one clock', lag is not None and abs(lag['seconds']) < (0.12 if cli.engine == 'chromium' else 0.25), lag) # includes the delay of the fake microphone
    check('vision results are written once', metric(P, 'headTilt')['n'] <= r['frames']['face'])
    check('raw microphone requested', page.evaluate('__asked.audio.noiseSuppression===false'))
    check('only GET requests leave the page', all(q.method == 'GET' and q.post_data is None for q in page.external), len(page.external))
    if REAL: return
    e = r['events']; check('one laugh found; the cough is not one', len(e) == 1 and 15.5 < e[0]['start'] < 17.6 and 23 < e[0]['end'] < 25.2 and e[0]['face'] is True, [(x['start'], x['end'], x['evidence']) for x in e])
    check('transient model error survived', r['states']['face'] == 'READY' and any('transient' in x for x in r['errors']))
    check('single ghost withheld, scan continues', r['withheldFrames'] == 1, r['withheldFrames'])
    check('one frame is never counted twice', 0 < r['frames']['camera'] <= 31 * 32, r['frames'])
    start(page, 'quick'); page.wait_for_timeout(1500); page.click('#stop')
    check('models are reused between scans', page.evaluate('window.__created') == 1); check('stop releases the camera', page.evaluate("document.getElementById('v').srcObject===null"))

@scenario('distance')
def distance():
    # One standing person, progressively smaller. V0.7 found none of these faces.
    for h in (640, 480, 360):
        page = open_page([{'x': 0.7, 'y': 0.25, 'h': h}]); r = scan(page, 9 if REAL else 5); m = metric(r['people'][0], 'headTilt'); facts(page, r)
        check(f'face {round(h / 7.5 * 0.78)} px wide is measured', m['n'] > 15 and close_to(m['median'], 10, 4), (m['n'], m['median'], m['confidence'], m['missing'], metric(r['people'][0], 'irisOffset')['missing'])); page.context.close()

@scenario('group')
def group():
    # Four standing people, one laughs. Tilts are 10, -10, 20, -20 by drawing, so any mix-up shows.
    TILT = [10, -10, 20, -20]; page = open_page([{'x': 0.86}, {'x': 0.62, 'laughs': True}, {'x': 0.38}, {'x': 0.14}], **PHONE); start(page, people=4); page.wait_for_timeout(18000)
    page.click('#personTabs button:nth-child(2)'); page.wait_for_timeout(700); tab = page.text_content('#headTilt'); shot(page, 'group'); done(page, 30); r = export(page); facts(page, r)
    T = [metric(x, 'headTilt') for x in r['people']]
    check('four people keep their own measurements', all(close_to(t['median'], w, 4) and t['spread'] < 4 and t['n'] > 15 for t, w in zip(T, TILT)), [(t['median'], t['spread'], t['n']) for t in T])
    wrong = sum(1 for row in r['rows'] for q in [row, *row.get('people', [])] if 'headTilt' in q and abs(q['headTilt'] - TILT[q.get('person', 1) - 1]) > 8)
    check('no single reading landed on the wrong person', wrong == 0, wrong); check('person tabs switch the tiles', tab not in ('—', None) and abs(int(tab) + 10) < 4, tab)
    if not REAL: e = r['events']; check('group laugh shows who moved', len(e) == 1 and [x['face'] for x in e[0]['people']] == [False, True, False, False], [x['face'] for x in e[0]['people']] if e else e)
    check('group scan has no errors', not page.errs and r['withheldFrames'] == 0, (page.errs, r['withheldFrames'])); check('consent is cleared after a group scan', page.is_disabled('#start') and not page.is_checked('#consent'))

@scenario('crossing')
def crossing():
    RED, BLUE = '#a8433a', '#3a62a8'
    def owners(r): # each person's head tilt gives them away: 10 for the first, -10 for the second
        out = [dict(right=0, late=0, wrong=0, unsure=0) for _ in range(2)]
        for row in r['rows']:
            for q in [row, *row['people']]:
                if 'headTilt' not in q: continue
                n = q.get('person', 1) - 1; ok = abs(q['headTilt'] - (10, -10)[n]) < 6
                if q.get('unsure'): out[n]['unsure'] += 1
                else: out[n]['right' if ok else 'wrong'] += 1; out[n]['late'] += ok and q['t'] > 12
        return out
    # Different shirts: they pass each other and keep their numbers.
    page = open_page([{'x': 0.7, 'shirt': RED, 'path': [[6, 10, 0.3]]}, {'x': 0.3, 'shirt': BLUE, 'path': [[6, 10, 0.7]]}]); r = scan(page, 16, people=2); o = owners(r); facts(page, r)
    check('crossing in different clothes: nobody mixed up, everyone measured again', all(p['wrong'] == 0 and p['late'] > 5 for p in o), (o, [p['doubts'] for p in r['people']]))
    page.context.close()
    # Same shirts, one hidden behind the other for three seconds: position and clothing cannot tell them apart.
    page = open_page([{'x': 0.7, 'path': [[6, 8, 0.5], [11, 13, 0.3]]}, {'x': 0.3, 'path': [[6, 8, 0.5], [11, 13, 0.7]]}]); r = scan(page, 19, people=2); o = owners(r); facts(page, r)
    print('      LOOKS', json.dumps(page.evaluate('window.__looks||[]')), flush=True)
    print('      readings per half second, 7-14 s:', [[sum(1 for x in rows if 'headTilt' in x and h <= 2 * x['t'] < h + 1) for h in range(14, 28)] for rows in (r['rows'], [q for x in r['rows'] for q in x['people']])], flush=True)
    check('hidden meeting in the same clothes: never a silent mix-up', all(p['wrong'] == 0 for p in o) and any(p['unsure'] > 5 for p in o), (o, [p['doubts'] for p in r['people']]))

@scenario('strangers')
def strangers():
    page = open_page([{'x': 0.8}, {'x': 0.5}, {'x': 0.2, 'from': 3}]); start(page, 'quick', 2); done(page, 15); last = export(page)['rows'][-1]['t']
    check('uninvited person stops a group scan', 'More people in view' in page.text_content('#status') and 2.9 < last < 8, last)
    page.context.close(); page = open_page([{'x': 0.65}, {'x': 0.3, 'from': 3}]); start(page, 'quick'); done(page, 15); last = export(page)['rows'][-1]['t']
    check('second person stops a solo scan', 'second person' in page.text_content('#status') and 2.9 < last < 8, last)

@scenario('leaving')
def leaving():
    page = open_page([{'x': 0.75, 'until': 4}, {'x': 0.25}]); start(page, 'quick', 2); page.wait_for_timeout(6500); gone = page.text_content('#headTilt')
    page.click('#personTabs button:nth-child(2)'); page.wait_for_timeout(700); other = page.text_content('#headTilt')
    check('one person leaving does not affect the other', gone == '—' and other != '—' and abs(int(other) + 10) < 4, (gone, other)); page.uncheck('#consent2'); check('any one person can stop the scan', 'Consent withdrawn' in page.text_content('#status'))

@scenario('portrait')
def portrait():
    page = open_page([{'x': 0.5, 'y': 0.3, 'h': 700}], size=(720, 1280)); r = scan(page, 7 if REAL else 4); m = metric(r['people'][0], 'headTilt'); facts(page, r)
    check('portrait camera works', m['n'] > 10 and close_to(m['median'], 10, 4), (m['n'], m['median']))

NO_FRAME_CALLBACKS = 'delete HTMLVideoElement.prototype.requestVideoFrameCallback'
@scenario('dark room', 'real')
def dark_room():
    # One person with a 67 px face and a slightly open mouth; after 7 seconds the light drops to a third.
    page = open_page([{'x': 0.5, 'h': 640, 'mouth': 0.5}], dark=7); start(page, 'quick'); page.wait_for_timeout(14000); told = page.text_content('#status'); page.wait_for_timeout(2000); page.click('#stop'); r = export(page); facts(page, r)
    got = lambda key, a, b: [x[key] for x in r['rows'] if key in x and a < x['t'] < b]; tilt, late = got('headTilt', 9, 99), {x['why'].get('mouthOpen') for x in r['rows'] if x['t'] > 9.5}
    print('      clarity', r['people'][0]['pictureClarity'], {k: [(med(got(k, a, b)), len(got(k, a, b))) for a, b in ((1, 7), (9.5, 99))] for k in ('headTilt', 'headYaw', 'headPitch', 'mouthOpen', 'irisOffset')}, flush=True)
    check('bright: small face gives mouth and iris readings', len(got('mouthOpen', 1, 7)) > 10 and len(got('irisOffset', 1, 7)) > 10)
    check('dark: fine detail is withheld and the reason shown', len(got('mouthOpen', 9.5, 99)) <= 2 and 'too dark or grainy' in late and 'dark and grainy' in told, (late, told))
    check('dark: head tilt still measured', len(tilt) > 5 and close_to(med(tilt), 10, 4), (med(tilt), len(tilt)))

@scenario('frozen camera')
def frozen():
    # The picture stops for four seconds while sound goes on, as after a call on a phone.
    page = open_page([{'x': 0.5}], freeze=[4, 8]); start(page, 'quick'); page.wait_for_timeout(6500); told = page.text_content('#status'); page.wait_for_timeout(7000); page.click('#stop'); r = export(page); facts(page, r)
    seen = [x['t'] for x in r['rows'] if 'headTilt' in x]; why = {x['why'].get('headTilt') for x in r['rows'] if 5.8 < x['t'] < 7.8}
    check('frozen camera: nothing is measured from an old picture', not [t for t in seen if 4.4 < t < 7.9], [t for t in seen if 4.4 < t < 7.9])
    check('frozen camera: the reason is recorded and shown', why == {'camera frozen'} and 'frozen' in told and r['capture']['cameraFreezes'] == 1 and 3 < r['capture']['cameraFrozenSeconds'] < 8, (why, told, r['capture']))
    check('frozen camera: measuring resumes and sound never stopped', len([t for t in seen if t > 8.3]) > 10 and r['audio']['gaps'] == 0 and not page.errs, (len(seen), r['audio']['gaps'], page.errs, page.text_content('#log')))
    page.context.close(); late = lambda r, a: len([1 for x in r['rows'] if 'headTilt' in x and x['t'] > a])
    # The same in a browser that never announces frames.
    page = open_page([{'x': 0.5}], freeze=[4, 8], init=NO_FRAME_CALLBACKS); r = scan(page, 11); facts(page, r); why = {x['why'].get('headTilt') for x in r['rows'] if 5.8 < x['t'] < 7.8}
    check('frozen camera, no frame callbacks: noticed, then resumed', why == {'camera frozen'} and late(r, 8.3) > 4 and r['capture']['cameraFreezes'] == 1, (why, late(r, 8.3), r['capture'])); page.context.close()
    # Pictures keep coming but the browser stops announcing them.
    page = open_page([{'x': 0.5}], init='const f=HTMLVideoElement.prototype.requestVideoFrameCallback;if(f)HTMLVideoElement.prototype.requestVideoFrameCallback=function(g){return f.call(this,(a,b)=>{if(!(window.__t0&&performance.now()-window.__t0>3000))g(a,b)})}'); r = scan(page, 10); facts(page, r)
    check('frame callbacks fall silent: measuring goes on by comparing pictures', late(r, 6.5) > 15, (late(r, 6.5), page.text_content('#log')))

@scenario('fallbacks')
def fallbacks():
    page = open_page([{'x': 0.5}], init='delete window.OffscreenCanvas'); r = scan(page, 9 if REAL else 5); facts(page, r)
    check('no background vision (iOS 15-16): runs on the page without losing sound', r['capture'].get('vision') == 'main' and r['capture']['capture'] == 'AudioWorklet' and r['audio']['gaps'] == 0 and len(r['windows']) >= 6 and metric(r['people'][0], 'headTilt')['n'] > 10 and not page.errs, (len(r['windows']), r['audio']['gaps'], page.errs))
    page.context.close(); OLD = 'delete window.AudioWorkletNode;Object.defineProperty(BaseAudioContext.prototype,"audioWorklet",{value:undefined});delete HTMLVideoElement.prototype.requestVideoFrameCallback;Object.defineProperty(navigator,"wakeLock",{value:undefined});delete window.OffscreenCanvas'
    page = open_page([{'x': 0.5}], init=OLD); r = scan(page, 9 if REAL else 5); facts(page, r)
    check('very old browser: still measures, and reports any lost sound', r['capture']['capture'] == 'ScriptProcessor' and len(r['windows']) >= 3 and metric(r['people'][0], 'headTilt')['n'] > 10 and not page.errs, (len(r['windows']), r['audio']['gaps'], page.errs))

@scenario('model trouble', 'mock')
def model_trouble():
    page = open_page([{'x': 0.5}], {'noWorker': True}); r = scan(page, 3); page.context.close()
    check('worker that cannot run the models falls back', r['capture'].get('vision') == 'main' and metric(r['people'][0], 'headTilt')['n'] > 10, r['capture'])
    # No WebGL in workers (iOS 16): the page takes over without the worker fetching the models first. None at all (Lockdown Mode): said plainly.
    NO_GL = 'const g=HTMLCanvasElement.prototype.getContext;HTMLCanvasElement.prototype.getContext=function(k,...a){return /webgl/.test(k)?null:g.call(this,k,...a)}'
    page = open_page([{'x': 0.5}], init=NO_GL + ';delete window.OffscreenCanvas', needs_gl=True); r = scan(page, 2.5); page.context.close()
    check('no WebGL at all: said plainly, sound still measured', r['states']['face'] == 'FAILED' and any('WebGL 2 is not available' in x for x in r['errors']) and any('db' in x for x in r['rows']) and len(page.external) <= 3, (r['errors'], len(page.external)))
    page = open_page([{'x': 0.5}], offline=True); r = scan(page, 2.5); page.context.close()
    check('no models: failures reported, no invented values', set(r['states'].values()) == {'FAILED'} and all('smile' not in x and x['why']['smile'] == 'model unavailable' for x in r['rows']) and any('db' in x for x in r['rows']))
    def stalls(cost): # page frames that took over 60 ms
        page = open_page([{'x': 0.5}], {'faceMs': cost, 'poseMs': cost}); start(page, 'quick')
        page.evaluate('window.__slow=0;let l=performance.now();(function f(){const n=performance.now();if(n-l>60)window.__slow++;l=n;requestAnimationFrame(f)})()'); page.wait_for_timeout(8000); slow = page.evaluate('window.__slow'); page.click('#stop'); r = export(page); page.context.close(); return slow, r
    (fast, _), (slow, r) = stalls(0), stalls(80); check('slow models do not freeze the page', slow <= fast + 6 and r['audio']['gaps'] == 0, (fast, slow, r['performance']))
    page = open_page([{'x': 0.5}], {'loadMs': 6000}); page.check('#consent'); page.click('#start'); page.wait_for_timeout(3500); told = page.text_content('#status'); page.wait_for_function("document.getElementById('status').textContent==='Scan active.'", timeout=30000)
    check('slow download: progress is shown and the scan waits', 'Loading' in told and ' s' in told and page.text_content('#faceState') == 'FACE: READY', told)

with sync_playwright() as p:
    browser = getattr(p, cli.engine).launch(args=FLAGS if cli.engine == 'chromium' else []); print(cli.engine, browser.version, 'real models' if REAL else 'mock models', flush=True)
    for name, only, run in scenarios:
        if (cli.only and name not in cli.only.split(',')) or only == ('mock' if REAL else 'real'): continue
        try: run()
        except Exception as e:
            check(f'scenario "{name}" ran to the end', False, str(e).splitlines()[0][:400])
            try: print('      app log:', pages[-1].text_content('#log').replace('\n', ' | ')[:900], '· status:', pages[-1].text_content('#status'), pages[-1].errs[:3])
            except Exception: pass
        for page in pages:
            try: page.context.close()
            except Exception: pass
        pages.clear()
    if SHOTS and not cli.only: page = open_page([{'x': 0.5, 'y': 0.35, 'h': 1100}], viewport={'width': 1280, 'height': 900}); start(page, 'quick'); page.wait_for_timeout(8000); shot(page, 'desktop')
    browser.close()
print('\n' + (f'{len(failures)} FAILED: {failures}' if failures else 'ALL PASSED')); sys.exit(bool(failures))
