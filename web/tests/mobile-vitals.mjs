import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { withEditorSite } from './editor-site.mjs';

const limits = { LCP: 1800, INP: 150, CLS: 0.05 };
const samples = 5;
const probe = await readFile(new URL('web-vitals.iife.js', import.meta.resolve('web-vitals')), 'utf8');
const init = probe + '\n(' + (() => {
  const values = window.__vitals = { CLS: 0 };
  for (const name of ['LCP', 'INP', 'CLS']) {
    webVitals['on' + name](metric => { values[name] = metric.value; }, { reportAllChanges: true });
  }
}).toString() + ')()';

const status = (page, message) => page.getByRole('status').filter({ hasText: message });
const editor = page => page.getByRole('textbox', { name: 'Cell A1', exact: true });
const save = page => page.getByRole('button', { name: 'Save changes', exact: true });

async function seed(page) {
  const file = page.getByLabel('Import CSV', { exact: true });
  await file.and(page.locator(':enabled')).waitFor();
  await file.setInputFiles({
    name: 'benchmark.csv', mimeType: 'text/csv',
    buffer: Buffer.from(Array.from({ length: 96 }, (_, index) =>
      [index + 1, '=SUM(A' + (index + 1) + ',1)', 'Synthetic data', 'Mobile grid', 1, 2, 3, 4]
        .map(cell => '"' + cell + '"').join(',')).join('\r\n'))
  });
  await page.getByRole('button', { name: 'Replace grid with CSV' }).click();
  await status(page, /^CSV imported\.$/).waitFor();
  const create = page.getByRole('button', { name: 'Create sheet', exact: true });
  if (await create.isVisible()) await create.click();
  else await save(page).click();
  await status(page, /^Saved$/).waitFor();
}

async function openEditor(page) {
  await editor(page).click();
}

async function editAndSave(page) {
  await editor(page).press('End');
  await editor(page).press('1');
  await status(page, /^Unsaved changes$/).waitFor();
  await save(page).click();
  await status(page, /^Saved$/).waitFor();
}

async function download(page) {
  const file = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Export saved CSV', exact: true }).click();
  assert.match(await readFile(await (await file).path(), 'utf8'), /Synthetic data/);
}

const journeys = [
  { name: 'Public home', path: '/', signedIn: false, js: 125_000, wasm: 135_000, act: skipToContent },
  { name: 'Public export help', path: '/support/export', signedIn: false, js: 0, wasm: 0, act: skipToContent },
  { name: 'Editor open', path: '/', signedIn: true, js: 125_000, wasm: 135_000, act: openEditor },
  { name: 'Edit/save', path: '/', signedIn: true, js: 125_000, wasm: 135_000, act: editAndSave },
  { name: 'Export', path: '/', signedIn: true, js: 125_000, wasm: 135_000, act: download }
];

async function skipToContent(page) {
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  assert.equal(await page.getByRole('main').evaluate(el => el === document.activeElement), true);
}

function p75(values) {
  return values.sort((left, right) => left - right)[Math.ceil(values.length * 0.75) - 1];
}

const failures = [];
await withEditorSite(async ({ browser, origin, sha, open, signIn, ignoreHTTPSErrors }) => {
  const setup = await browser.newContext({ ignoreHTTPSErrors });
  try {
    await signIn(setup);
    const page = await setup.newPage();
    await open(page);
    await page.locator('#svelte-announcer').waitFor({ state: 'attached' });
    await seed(page);
  } finally {
    await setup.close();
  }

  for (const journey of journeys) {
    const results = { cold: [], warm: [] };
    for (let index = 0; index < samples; index++) {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 }, deviceScaleFactor: 2,
        isMobile: true, hasTouch: true, ignoreHTTPSErrors
      });
      try {
        await context.addInitScript({ content: init });
        if (journey.signedIn) await signIn(context);
        const page = await context.newPage();
        const cdp = await context.newCDPSession(page);
        // Keep Chromium's HTTP cache enabled. Playwright interception disables it.
        await cdp.send('Network.enable');
        await cdp.send('Network.emulateNetworkConditions', {
          offline: false, latency: 150, downloadThroughput: 200_000, uploadThroughput: 93_750
        });
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });

        for (const cache of ['cold', 'warm']) {
          await open(page, journey.path);
          await page.waitForFunction(() => Number.isFinite(window.__vitals?.LCP));
          // Wait for Kit's mount marker before sending input to an enhanced form or grid.
          if (journey.path === '/') await page.locator('#svelte-announcer').waitFor({ state: 'attached' });
          const readyMs = await page.evaluate(() => Math.round(performance.now()));
          const actionStart = performance.now();
          await journey.act(page);
          const actionMs = Math.round(performance.now() - actionStart);
          await page.waitForFunction(() => Number.isFinite(window.__vitals?.INP));
          const values = await page.evaluate(async () => {
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const files = extension => performance.getEntriesByType('resource').filter(entry =>
              entry.name.startsWith(location.origin + '/_app/') && entry.name.endsWith(extension));
            const scripts = files('.js');
            return {
              ...window.__vitals,
              js: scripts.reduce((total, entry) => total + entry.decodedBodySize, 0),
              jsTransferred: scripts.reduce((total, entry) => total + entry.transferSize, 0),
              wasm: files('.wasm').reduce((total, entry) => total + entry.decodedBodySize, 0),
              fonts: performance.getEntriesByType('resource').filter(entry => /\.(woff2?|ttf)(?:\?|$)/i.test(entry.name)).length
            };
          });
          results[cache].push({ ...values, readyMs, actionMs });
        }
      } finally {
        await context.close();
      }
    }

    for (const [cache, rows] of Object.entries(results)) {
      const metrics = Object.fromEntries(
        Object.keys(rows[0]).map(name => [name, p75(rows.map(row => row[name]))])
      );
      console.log(JSON.stringify({ origin, sha, journey: journey.name, cache, samples, ...metrics }));
      for (const [metric, limit] of Object.entries({ ...limits, js: journey.js, wasm: journey.wasm, fonts: 0 })) {
        if (metrics[metric] > limit) failures.push(journey.name + ' ' + cache + ' ' + metric + ' ' + metrics[metric] + ' > ' + limit);
      }
    }
  }
});

if (failures.length) console.error(failures.join('\n'));
if (process.env.VITALS_REPORT_ONLY !== '1') assert.deepEqual(failures, [], 'Mobile performance budget exceeded');
