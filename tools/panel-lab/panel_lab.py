#!/usr/bin/env python3
"""
panel-lab — does the gota-bots control panel actually take clicks?

gota.io is unreachable from this sandbox (Cloudflare 403 "VPN Detected"), so we
cannot inspect its live DOM. Instead we replay the *conditions* that make a
fixed-position panel unclickable, one per scenario page, and drive the real
userscript with real mouse events. A click only counts as delivered if the hub
stub records the matching action message.

  S0 clean       — plain page, full-screen canvas
  S1 late-z      — a full-screen div appended AFTER the panel with the same
                   max z-index (wins the stacking tie -> sits on top)
  S2 body-wipe   — the game replaces <body> every 1.1s (realm games do this)
  S3 pe-none     — html/body { pointer-events:none } + a covering div
  S4 swallow     — page listener on WINDOW capture calls stopImmediatePropagation
                   on pointerdown+click (runs before any document listener)
  S5 capture     — page calls setPointerCapture on body on pointerdown
  S6 fullscreen  — the game canvas goes fullscreen

Usage:  python3 tools/panel-lab/panel_lab.py [--only S1,S4] [--headed]
"""
import argparse
import json
import os
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, '..', '..'))
USERSCRIPT = os.path.join(REPO, 'userscript', 'gota-bots.user.js')

PAGE_PORT = 8791
HUB_PORT = 5000

CANVAS = ('<canvas id="game" width="1280" height="800" '
          'style="position:fixed;inset:0;width:100%;height:100%;background:#0b0f14"></canvas>')

PAGES = {
    'S0': CANVAS,
    'S1': CANVAS + """
<script>
setTimeout(function () {
  var d = document.createElement('div');
  d.id = 'late-overlay';
  d.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(255,0,0,0.04)';
  document.body.appendChild(d);
}, 700);
</script>""",
    'S2': CANVAS + """
<script>
setInterval(function () {
  var nb = document.createElement('body');
  nb.style.cssText = 'margin:0;background:#0b0f14';
  nb.innerHTML = '<canvas style="position:fixed;inset:0;width:100%;height:100%;background:#0b0f14"></canvas>';
  document.documentElement.replaceChild(nb, document.body);
}, 1100);
</script>""",
    'S3': """<style>html,body{pointer-events:none}</style>""" + CANVAS + """
<div id="cover" style="position:fixed;inset:0;z-index:2147483647;pointer-events:auto;background:rgba(0,0,255,0.04)"></div>""",
    'S4': CANVAS + """
<script>
['pointerdown', 'click', 'mousedown', 'mouseup'].forEach(function (t) {
  window.addEventListener(t, function (e) { e.stopImmediatePropagation(); }, true);
});
</script>""",
    'S5': CANVAS + """
<script>
document.addEventListener('pointerdown', function (e) {
  try { document.body.setPointerCapture(e.pointerId); } catch (err) {}
}, true);
</script>""",
    'S6': CANVAS + """
<button id="fs" style="position:fixed;left:8px;bottom:8px;z-index:5">fs</button>
<script>
document.getElementById('fs').addEventListener('click', function () {
  document.getElementById('game').requestFullscreen().catch(function () {});
});
</script>""",
}

PAGE_TMPL = """<!doctype html><html><head><meta charset="utf-8">
<title>{name}</title></head>
<body style="margin:0;background:#0b0f14;overflow:hidden">
{body}
</body></html>"""


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        name = self.path.strip('/').split('?')[0].upper()
        body = PAGES.get(name)
        if body is None:
            self.send_response(404)
            self.end_headers()
            return
        html = PAGE_TMPL.format(name=name, body=body).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Content-Length', str(len(html)))
        self.end_headers()
        self.wfile.write(html)

    def log_message(self, *a):
        pass


def start_pages():
    srv = ThreadingHTTPServer(('127.0.0.1', PAGE_PORT), Handler)
    Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def hub_alive():
    import urllib.request
    try:
        with urllib.request.urlopen('http://127.0.0.1:%d/status' % HUB_PORT, timeout=1) as r:
            return r.status == 200
    except Exception:
        return False


def start_hub():
    if hub_alive():
        return None
    p = subprocess.Popen(['node', os.path.join(HERE, 'hub-stub.js'), str(HUB_PORT)],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(50):
        if hub_alive():
            return p
        time.sleep(0.1)
    raise RuntimeError('hub stub did not come up')


def hub_log(clear=False):
    import urllib.request
    url = 'http://127.0.0.1:%d/log%s' % (HUB_PORT, '?clear=1' if clear else '')
    with urllib.request.urlopen(url, timeout=2) as r:
        return json.loads(r.read().decode())


def btn_rect(page, label):
    return page.evaluate("""(label) => {
      const p = document.getElementById('gota-bots-panel');
      if (!p) return null;
      const nodes = [...p.querySelectorAll('span')];
      const b = nodes.find((s) => s.textContent.trim() === label);
      if (!b) return null;
      const r = b.getBoundingClientRect();
      if (!r.width || !r.height) return null;
      return {x: r.left + r.width / 2, y: r.top + r.height / 2,
              w: r.width, h: r.height, top: r.top, left: r.left};
    }""", label)


def audit(page):
    try:
        return page.evaluate("() => (window.__gotaBotsSandbox && window.__gotaBotsSandbox.audit) ? window.__gotaBotsSandbox.audit() : null")
    except Exception as e:
        return {'error': str(e)}


def hit_test(page, x, y):
    return page.evaluate("""([x, y]) => {
      const p = document.getElementById('gota-bots-panel');
      const el = document.elementFromPoint(x, y);
      return {
        tag: el ? el.tagName + (el.id ? '#' + el.id : '') : null,
        insidePanel: !!(p && el && p.contains(el)),
      };
    }""", [x, y])


def panel_visible(page):
    """Screenshot the panel's own rect and count bright pixels.

    This is the assertion that v4.0.1 failed: it re-parented the panel into a
    fullscreen <canvas>, whose children are NOT rendered, so the panel kept a
    non-zero rect and answered getBoundingClientRect but painted nothing.
    Clicks alone cannot catch that — a screenshot can.
    """
    import io
    from PIL import Image
    r = page.evaluate("""() => {
      const p = document.getElementById('gota-bots-panel');
      if (!p) return null;
      const b = p.getBoundingClientRect();
      return b.width && b.height ? {x: b.x, y: b.y, w: b.width, h: b.height} : null;
    }""")
    if not r:
        return {'visible': False, 'bright': 0, 'why': 'no rect'}
    clip = {'x': max(0, int(r['x'])), 'y': max(0, int(r['y'])),
            'width': max(1, int(r['w'])), 'height': max(1, int(r['h']))}
    img = Image.open(io.BytesIO(page.screenshot(clip=clip))).convert('L')
    px = list(img.getdata())
    bright = sum(1 for v in px if v > 140)
    return {'visible': bright > 40, 'bright': bright, 'total': len(px)}


def click(page, label, settle=0.55):
    r = btn_rect(page, label)
    if not r:
        return {'ok': False, 'why': 'button not found / zero-size', 'rect': None}
    hub_log(clear=True)
    page.mouse.click(r['x'], r['y'])
    time.sleep(settle)
    msgs = [m['msg'] for m in hub_log()]
    return {'ok': bool(msgs), 'rect': r, 'msgs': msgs,
            'hit': hit_test(page, r['x'], r['y'])}


def feed_hold(page):
    r = btn_rect(page, 'FEED')
    if not r:
        return {'ok': False, 'why': 'FEED not found'}
    hub_log(clear=True)
    page.mouse.move(r['x'], r['y'])
    page.mouse.down()
    time.sleep(0.35)
    page.mouse.up()
    time.sleep(0.35)
    msgs = [m['msg'] for m in hub_log()]
    downs = [m.get('down') for m in msgs if m.get('t') == 'feed']
    return {'ok': True in downs and False in downs, 'msgs': msgs}


BUTTONS = ['SPLIT', 'SPAWN', 'DESPAWN', 'STOP', '+', '−']


def run(page, name, headed=False):
    out = {'scenario': name, 'buttons': {}, 'feed': None, 'audit': None, 'visible': None}
    page.goto('http://127.0.0.1:%d/%s' % (PAGE_PORT, name.lower()))
    time.sleep(1.8)

    if name == 'S6':
        try:
            page.click('#fs')
            time.sleep(1.2)
        except Exception:
            pass

    out['audit'] = audit(page)
    out['visible'] = panel_visible(page)

    for b in BUTTONS:
        out['buttons'][b] = click(page, b)

    out['feed'] = feed_hold(page)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--only', default='')
    ap.add_argument('--headed', action='store_true')
    ap.add_argument('--json', default='')
    args = ap.parse_args()

    src = open(USERSCRIPT, encoding='utf-8').read()
    names = [n.strip().upper() for n in args.only.split(',') if n.strip()] or list(PAGES)

    start_pages()
    hub = start_hub()
    results = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=not args.headed,
                                        args=['--disable-features=CalculateNativeWinOcclusion'])
            ctx = browser.new_context(viewport={'width': 1280, 'height': 800})
            page = ctx.new_page()
            page.add_init_script(src)
            for n in names:
                res = run(page, n, args.headed)
                results.append(res)
                a = res['audit'] or {}
                pa = (a.get('panel') or {}) if isinstance(a, dict) else {}
                print('\n=== %s ===' % n)
                print('  audit: panel=%s connected=%s topLayer=%s/open=%s parent=%s centerClick=%s fs=%s' % (
                    pa.get('exists'), pa.get('connected'), pa.get('topLayer'), pa.get('topLayerOpen'),
                    pa.get('parent'), pa.get('receivesClicksAtCenter'), pa.get('fullscreenElement')))
                vis = res['visible'] or {}
                print('  [%s] VISIBLE  bright=%s/%s' % ('PASS' if vis.get('visible') else 'FAIL',
                                                         vis.get('bright'), vis.get('total')))
                for b, r in res['buttons'].items():
                    tag = 'PASS' if r['ok'] else 'FAIL'
                    hit = (r.get('hit') or {}).get('tag')
                    print('  [%s] %-8s hit=%-22s %s' % (tag, b, hit, r.get('msgs') or r.get('why')))
                print('  [%s] FEED     %s' % ('PASS' if res['feed']['ok'] else 'FAIL',
                                               res['feed'].get('msgs') or res['feed'].get('why')))
            browser.close()
    finally:
        if hub:
            hub.terminate()

    if args.json:
        with open(args.json, 'w', encoding='utf-8') as f:
            json.dump(results, f, indent=1)
        print('\nwrote %s' % args.json)

    total = sum(len(r['buttons']) + 2 for r in results)
    passed = sum(sum(1 for x in r['buttons'].values() if x['ok']) + (1 if r['feed']['ok'] else 0)
                 + (1 if (r['visible'] or {}).get('visible') else 0)
                 for r in results)
    print('\n%d/%d checks passed (clicks + feed + visibility)' % (passed, total))
    return 0 if passed == total else 1


if __name__ == '__main__':
    sys.exit(main())
