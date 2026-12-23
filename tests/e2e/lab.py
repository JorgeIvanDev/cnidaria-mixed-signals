"""Runs src/lab.html (real models, synthetic input) and prints its report: python3 tests/e2e/lab.py [chromium|webkit]"""
import functools, http.server, pathlib, sys, threading
from playwright.sync_api import sync_playwright
ROOT = pathlib.Path(__file__).resolve().parents[2]; ENGINE = sys.argv[1] if len(sys.argv) > 1 else 'chromium'
class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
s = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=str(ROOT / 'src'))); threading.Thread(target=s.serve_forever, daemon=True).start()
with sync_playwright() as p:
    args = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] if ENGINE == 'chromium' else []
    page = getattr(p, ENGINE).launch(args=args).new_page(); page.on('pageerror', lambda e: print('PAGE ERROR', e))
    page.goto(f'http://127.0.0.1:{s.server_port}/lab.html'); page.click('#run')
    try: page.wait_for_function("document.getElementById('state').textContent==='Done'", timeout=1200000)
    except Exception as e: print('TIMED OUT in', page.text_content('#state'))
    out = page.text_content('#out'); print(out); pathlib.Path(f'lab-{ENGINE}.txt').write_text(out); page.locator('#view').screenshot(path=f'lab-{ENGINE}.png')
    sys.exit('ERROR' in out)
