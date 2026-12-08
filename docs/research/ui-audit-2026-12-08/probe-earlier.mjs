// UI audit round 3 (VM-1222), run 01M99RGA: clicks "Apply selected" on a lost global-controller session's plan card
// (finding l-earlier-session-pending, VM-1265) and prints the non-GET responses and console errors. Not product code.
//   node probe-earlier.mjs <base-url> <password> <chromium> <screenshot.png>
import { chromium } from '@playwright/test';
const [base, password, exe, shot] = process.argv.slice(2);
const b = await chromium.launch({ executablePath: exe, headless: true });
const ctx = await b.newContext({ viewport: { width: 1280, height: 800 } });
await ctx.request.post(`${base}/api/v1/auth/login`, { data: { password } });
const page = await ctx.newPage();
const resp = [];
page.on('response', (r) => r.request().method() !== 'GET' && resp.push(`${r.status()} ${r.request().method()} ${r.url().replace(base, '')}`));
const errs = []; page.on('console', (m) => m.type() === 'error' && errs.push(m.text().slice(0, 160)));
await page.goto(`${base}/controller`, { waitUntil: 'networkidle' });
await page.getByRole('button', { name: /earlier session/i }).first().click();
await page.waitForTimeout(800);
const apply = page.getByRole('button', { name: /^Apply selected/ }).first();
await apply.scrollIntoViewIfNeeded();
await apply.click();
await page.waitForTimeout(1500);
console.log(JSON.stringify({ resp, errs }, null, 1));
await page.screenshot({ path: shot });
await b.close();
