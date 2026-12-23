"""Real-model audio benchmark on public labelled clips. Downloads ESC-50 (CC BY-NC) and Mini LibriSpeech (CC BY) to a
temporary folder; nothing is committed or redistributed. Prints one CSV line per window."""
import csv, functools, http.server, io, json, pathlib, shutil, subprocess, tarfile, tempfile, threading, urllib.request
from playwright.sync_api import sync_playwright
ROOT = pathlib.Path(__file__).resolve().parents[2]; site = pathlib.Path(tempfile.mkdtemp()); shutil.copytree(ROOT / 'src', site, dirs_exist_ok=True); bench = site / 'bench'; bench.mkdir()
def get(*urls):
    for u in urls:
        try: return urllib.request.urlopen(urllib.request.Request(u, headers={'User-Agent': 'Mozilla/5.0 (engine benchmark)'}), timeout=300).read()
        except Exception as e: print('unavailable:', u, e)
    raise SystemExit('no source available')
ESC = 'https://raw.githubusercontent.com/karolpiczak/ESC-50/master/'
want = {'laughing': 40, 'coughing': 15, 'sneezing': 15, 'breathing': 15, 'crying_baby': 15, 'clapping': 10, 'footsteps': 10, 'dog': 10, 'hen': 10, 'crow': 10, 'door_wood_knock': 10, 'keyboard_typing': 10}; seen = {}; index = []
def add(raw, suffix, label, fold):
    n = f'{len(index)}.wav'; src = site / ('t' + suffix); src.write_bytes(raw); subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', src, '-ac', '1', '-ar', '16000', '-t', '7', '-map_metadata', '-1', '-fflags', '+bitexact', '-c:a', 'pcm_s16le', bench / n], check=True); index.append({'file': n, 'label': label, 'fold': fold})
for r in csv.DictReader(io.StringIO(get(ESC + 'meta/esc50.csv').decode())):
    c = r['category']
    if seen.get((c, r['fold']), 0) < want.get(c, 0) // 5: seen[c, r['fold']] = seen.get((c, r['fold']), 0) + 1; # same share from every fold
    else: continue
    add(get(ESC + 'audio/' + r['filename']), '.wav', c, int(r['fold']))
speakers = {}
with tarfile.open(fileobj=io.BytesIO(get(*[h + '/resources/31/dev-clean-2.tar.gz' for h in ('https://www.openslr.org', 'https://openslr.trmal.net', 'https://us.openslr.org', 'https://openslr.elda.org')]))) as t:
    for m in t:
        if m.name.endswith('.flac'):
            who = m.name.split('/')[-3]
            if speakers.get(who, 0) < 3: speakers[who] = speakers.get(who, 0) + 1; add(t.extractfile(m).read(), '.flac', 'speech', 1 + int(who) % 5)
(bench / 'index.json').write_text(json.dumps(index)); print('clips', len(index), 'speakers', len(speakers))
class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
s = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Q, directory=str(site))); threading.Thread(target=s.serve_forever, daemon=True).start()
with sync_playwright() as p:
    page = p.chromium.launch(args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']).new_page(); page.goto(f'http://127.0.0.1:{s.server_port}/lab/bench.html')
    page.wait_for_function("document.getElementById('state').textContent!=='Running'", timeout=1200000); print(page.text_content('#state'))
    rows = [x.split(',') for x in page.text_content('#out').splitlines()]
    def rate(kind, at, need, rival):
        hit = [float(r[at]) >= need and (not rival or float(r[at]) > 0.5 * float(r[at + 2])) for r in rows if kind(r[0])]; return sum(hit) / len(hit)
    kinds = {'laughter found': lambda k: k == 'laughing', 'speech false hits': lambda k: k == 'speech', 'other false hits': lambda k: k not in ('laughing', 'speech')}
    print('windows', {n: sum(f(r[0]) for r in rows) for n, f in kinds.items()}); result = {}
    for name, old, new in (('as recorded', 5, 5), ('quiet, room noise', 8, 11), ('very quiet, room noise', 14, 17)):
        for rule, col, need, rival in (('V0.7', old, .05, False), ('V0.8', new, .02, True)): result[name, rule] = v = {n: rate(f, col, need, rival) for n, f in kinds.items()}; print(f'{name:24s} {rule}  ' + '  '.join(f'{n} {x:.1%}' for n, x in v.items()))
    q = result['quiet, room noise', 'V0.8']; raise SystemExit(q['laughter found'] < .4 or q['speech false hits'] > .01 or q['other false hits'] > .05)
