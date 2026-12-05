import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import axe from 'axe-core';
import { withEditorSite } from './editor-site.mjs';

export async function runEditorAudit(exercise) {
  const violations = [];
  await withEditorSite(async ({ browser, origin, sha, open: openPage, signIn, ignoreHTTPSErrors }) => {
    const context = await browser.newContext({
      viewport: { width: 320, height: 800 }, reducedMotion: 'reduce', ignoreHTTPSErrors
    });
    await context.route('https://static.cloudflareinsights.com/**', route => route.abort());
    let pendingSave;
    function holdNextSave() {
      pendingSave = Promise.withResolvers();
      return pendingSave.resolve;
    }

    await context.route(origin + '/**', async route => {
      const request = route.request();
      if (pendingSave && request.method() === 'POST' && new URL(request.url()).search.startsWith('?/save')) {
        const hold = pendingSave;
        pendingSave = undefined;
        await hold.promise;
      }
      await route.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const open = path => openPage(page, path);

    async function audit(state) {
      await page.evaluate(axe.source);
      const failures = await page.evaluate(async () => (await window.axe.run({
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] }
      })).violations.map(({ id, nodes }) => ({ id, targets: nodes.map(({ target }) => target) })));
      const width = page.viewportSize().width;
      const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      if (scrollWidth > width) violations.push(state + ' overflows ' + width + 'px to ' + scrollWidth + 'px');
      if (failures.length) violations.push(state + ' at ' + width + 'px: ' + JSON.stringify(failures));
    }

    await open();
    await audit('Signed out');
    await page.keyboard.press('Tab');
    await assertFocused(page.getByRole('link', { name: 'Skip to content' }));
    await page.keyboard.press('Enter');
    assert.equal(await page.getByRole('main').evaluate(el => el === document.activeElement), true);
    await tabTo(page, page.getByRole('button', { name: 'Sign in', exact: true }));

    await signIn(context);
    await open();
    await exercise({ page, context, open, audit, holdNextSave });
    await open('/support/export');
    await audit('Export help');
    await context.unrouteAll({ behavior: 'wait' });
    assert.deepEqual(violations, []);
    console.log(JSON.stringify({ origin, sha, viewport: 320, result: 'axe, keyboard, editing and export passed' }));
  });
}

export async function assertFocused(control) {
  await control.evaluate(el => {
    if (el !== document.activeElement) throw new Error('Focus did not reach ' + el.outerHTML.slice(0, 180));
    const { outlineStyle, outlineWidth } = getComputedStyle(el);
    if (outlineStyle !== 'solid' || parseFloat(outlineWidth) < 2) throw new Error('Missing focus outline');
  });
}

export async function tabTo(page, control) {
  for (let count = 0; count < 30; count++) {
    await page.keyboard.press('Tab');
    if (await control.evaluate(el => el === document.activeElement)) {
      await assertFocused(control);
      return;
    }
  }
  assert.fail('Tab did not reach ' + control);
}

export async function downloadWithKeyboard(page, control, filename) {
  await tabTo(page, control);
  const download = page.waitForEvent('download');
  await page.keyboard.press('Enter');
  const file = await download;
  assert.equal(file.suggestedFilename(), filename);
  return readFile(await file.path(), 'utf8');
}
