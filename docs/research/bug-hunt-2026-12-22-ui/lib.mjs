// UI bug hunt VM-2223: shared Playwright helpers for the hunt scripts. Research tooling, not product code.
// Chromium: the run's cached headless shell (HUNT_CHROME overrides). Screenshots go to HUNT_SHOTS (the git-ignored .playwright-mcp/hunt/shots).
/* global document, window, getComputedStyle -- browser code in page.evaluate callbacks */
import { chromium, firefox, webkit } from '@playwright/test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

export const PASSWORD = 'hunt-owner-password';
export const EXE =
  process.env.HUNT_CHROME ??
  `${process.env.PLAYWRIGHT_BROWSERS_PATH}/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell`;
export const SHOTS = process.env.HUNT_SHOTS ?? new URL('../../../.playwright-mcp/hunt/shots', import.meta.url).pathname;
mkdirSync(SHOTS, { recursive: true });

export const VIEWS = {
  desktop: { viewport: { width: 1280, height: 860 } },
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
};

/** Owner login through the API: the session cookies for a browser context. */
export async function login(base, password = PASSWORD) {
  const res = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  if (!res.ok) throw new Error(`login ${res.status}: ${await res.text()}`);
  const host = new URL(base).hostname;
  return res.headers.getSetCookie().map((c) => {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    return { name: pair.slice(0, i), value: pair.slice(i + 1), domain: host, path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' };
  });
}

/** Node-side API calls with the owner's cookies. */
export function api(base, cookies) {
  const cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  return async (method, path, body) => {
    const res = await fetch(`${base}/api/v1${path}`, {
      method,
      headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}), 'x-requested-with': 'hunt' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json };
  };
}

const SLOTS = new URL('../../../.playwright-mcp/hunt/slots', import.meta.url).pathname;
const held = new Set();
process.on('exit', () => held.forEach((f) => rmSync(f, { force: true })));

/** One of HUNT_BROWSERS (4) browser slots shared by every hunt script: the run container has 7.4 GB for all of them. */
async function slot() {
  mkdirSync(SLOTS, { recursive: true });
  const max = Number(process.env.HUNT_BROWSERS ?? 4);
  for (const end = Date.now() + 90_000; Date.now() < end; await new Promise((r) => setTimeout(r, 300))) {
    for (let i = 0; i < max; i++) {
      const f = `${SLOTS}/${i}`;
      try {
        writeFileSync(f, String(process.pid), { flag: 'wx' });
        held.add(f);
        return f;
      } catch {
        try {
          process.kill(Number(readFileSync(f, 'utf8')), 0);
        } catch (err) {
          if (err.code === 'ESRCH') rmSync(f, { force: true });
        }
      }
    }
  }
  return null;
}

/** Chromium in a slot of its own (freed when it closes). Long sweeps open a fresh page every 10 screens.
 *  HUNT_ENGINE=firefox|webkit takes that engine from a Playwright server (engines.sh) instead; it reaches the masters
 *  on this container's loopback through the connection. */
export async function launch() {
  const engine = { firefox, webkit }[process.env.HUNT_ENGINE];
  if (engine) return engine.connect(process.env.HUNT_PW_WS, { exposeNetwork: '<loopback>' });
  const f = await slot();
  const b = await chromium.launch({ executablePath: EXE, headless: true, args: ['--renderer-process-limit=3', '--disk-cache-size=1'] });
  b.on('disconnected', () => {
    if (!f) return;
    held.delete(f);
    rmSync(f, { force: true });
  });
  return b;
}

const TRACKER = `(() => {
  if (window.__vmNet) return;
  const net = { inflight: 0 };
  window.__vmNet = net;
  const track = (p) => { net.inflight++; const done = () => { net.inflight--; }; p.then(done, done); return p; };
  const f = window.fetch;
  window.fetch = function (...a) { return track(f.apply(this, a)); };
  for (const m of ['json', 'text', 'arrayBuffer', 'blob', 'formData']) {
    const o = Response.prototype[m];
    if (o) Response.prototype[m] = function () { return track(o.call(this)); };
  }
})();`;

/** Safari's focus rule (macOS and iOS): a click on a button, link, checkbox or radio without a tabindex does not focus it but
 *  takes the focus away from the field that had it. WebKit's Linux ports leave the rule out (HTMLFormControlElement and
 *  HTMLAnchorElement::isMouseFocusable), so HUNT_SAFARI_FOCUS=1 adds it, in any engine. */
const SAFARI_FOCUS = `addEventListener('mousedown', (e) => {
  if (e.defaultPrevented || !(e.target instanceof Element)) return;
  const text = 'textarea, select, [contenteditable="true"], input:not([type=button],[type=submit],[type=checkbox],[type=radio],[type=reset],[type=file],[type=range])';
  if (e.target.closest(text)) return;
  let el = e.target;
  while (el && !(el.hasAttribute('tabindex') && !el.disabled)) el = el.parentElement;
  e.preventDefault();
  if (el) el.focus({ preventScroll: true });
  else if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
})`;

/** A browser context at a view (desktop 1280 / phone 390) and theme (light / dark), logged in when cookies are given. */
export async function context(browser, base, { view = 'desktop', theme = 'light', cookies } = {}) {
  const { isMobile, ...rest } = VIEWS[view];
  const ctx = await browser.newContext({
    ...rest,
    ...(isMobile && process.env.HUNT_ENGINE !== 'firefox' ? { isMobile } : {}), // Firefox has no mobile emulation
    colorScheme: theme,
    locale: 'en-GB',
    timezoneId: 'UTC',
    baseURL: base,
    serviceWorkers: 'block',
  });
  if (cookies) await ctx.addCookies(cookies);
  await ctx.addInitScript(TRACKER);
  if (process.env.HUNT_SAFARI_FOCUS) await ctx.addInitScript(SAFARI_FOCUS);
  return ctx;
}

/** Collects console errors/warnings, page errors, failed requests and HTTP >= 400 answers of a page. */
export function watch(page) {
  const log = [];
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') log.push(`console.${m.type()}: ${m.text().slice(0, 300)}`);
  });
  page.on('pageerror', (e) => log.push(`pageerror: ${String(e).slice(0, 300)}`));
  page.on('requestfailed', (r) => {
    const f = r.failure()?.errorText ?? '';
    if (!/ERR_ABORTED/.test(f)) log.push(`requestfailed: ${r.method()} ${r.url()} ${f}`);
  });
  page.on('response', (r) => {
    if (r.status() >= 400) log.push(`http ${r.status()}: ${r.request().method()} ${r.url()}`);
  });
  return log;
}

/** No tracked fetch in flight and no short animation running, three frames in a row (as e2e quiet()). */
export async function quiet(page, timeout = 8000) {
  try {
    await page.waitForFunction(
      () => {
        const busy =
          (window.__vmNet?.inflight ?? 0) > 0 ||
          document.getAnimations().some((a) => {
            if (a.playState !== 'running') return false;
            const end = a.effect?.getComputedTiming().endTime;
            return typeof end === 'number' && Number.isFinite(end) && end <= 5000;
          });
        window.__vmCalm = busy ? 0 : (window.__vmCalm ?? 0) + 1;
        return window.__vmCalm >= 3;
      },
      null,
      { polling: 'raf', timeout },
    );
    return true;
  } catch {
    return false;
  }
}

export async function go(page, path, timeout = 8000) {
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await quiet(page, timeout);
}

export async function shot(page, name, { full = false } = {}) {
  const path = `${SHOTS}/${name}.png`;
  await page.screenshot({ path, fullPage: full });
  return path;
}

/** Layout heuristics of the current page: horizontal scroll, raw placeholders, text cut without an ellipsis. */
export async function heuristics(page) {
  return page.evaluate(() => {
    const out = [];
    const doc = document.documentElement;
    if (doc.scrollWidth > doc.clientWidth + 1) out.push(`horizontal scroll: ${doc.scrollWidth} > ${doc.clientWidth}`);
    const text = document.body.innerText;
    for (const raw of ['undefined', 'NaN', '[object Object]', 'Invalid Date', 'null']) {
      const re = new RegExp(`(^|[^\\w-])${raw.replace(/[[\]]/g, '\\$&')}([^\\w-]|$)`);
      if (re.test(text)) {
        const idx = text.search(re);
        out.push(`raw "${raw}": …${text.slice(Math.max(0, idx - 40), idx + 50).replace(/\n/g, ' ')}…`);
      }
    }
    // Elements that stick out of the viewport on the right (not inside a horizontal scroller).
    const vw = doc.clientWidth;
    let off = 0;
    for (const el of document.querySelectorAll('main *')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.right <= vw + 1) continue;
      let p = el.parentElement;
      let scroller = false;
      while (p && p !== document.body) {
        const s = getComputedStyle(p);
        if (/(auto|scroll|hidden|clip)/.test(s.overflowX)) {
          scroller = true;
          break;
        }
        p = p.parentElement;
      }
      if (!scroller && off++ < 3) out.push(`off-screen right: <${el.tagName.toLowerCase()} class="${String(el.className).slice(0, 50)}"> ${Math.round(r.right)} > ${vw} "${(el.textContent ?? '').trim().slice(0, 40)}"`);
    }
    return out;
  });
}
