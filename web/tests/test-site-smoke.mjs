import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const [origin, issuer, sha, phase = 'save'] = process.argv.slice(2);
assert.match(origin, /^https:\/\/ts-[a-z\d-]+-web\.[a-z\d-]+\.workers\.dev$/);
assert.match(issuer, /^https:\/\/ts-[a-z\d-]+-issuer\.[a-z\d-]+\.workers\.dev$/);
assert.match(sha, /^[a-f\d]{40}$/);
assert.ok(['save', 'interrupt', 'recover'].includes(phase));
const session = readFileSync(0, 'utf8').trim();
assert.match(session, /^[a-zA-Z0-9_-]{43}$/);

const browser = await chromium.launch();
const context = await browser.newContext();
const page = await context.newPage();
const cell = (target, key) => target.getByRole('textbox', { name: 'Cell ' + key, exact: true });
const header = (target) => target.getByRole('heading', { name: 'Your sheet' });
const status = (target, message = 'Saved') => target.getByRole('status').filter({ hasText: new RegExp('^' + message + '$') });
const save = (target, label = 'Save changes') => target.getByRole('button', { name: label, exact: true }).click();
const assertCell = async (target, key, value) => assert.equal(await cell(target, key).inputValue(), value);

async function verifyHtml(response) {
  assert.equal(response.headers()['x-app-revision'], sha);
  assert.match(response.headers()['x-request-id'], /^[a-f\d-]{36}$/);
  assert.match(await response.text(), /static\.cloudflareinsights\.com\/beacon\.min\.js/);
}

async function edit(target, key, value) {
  await cell(target, key).fill(value);
  await header(target).click();
  await status(target, 'Unsaved changes').waitFor();
}

async function exportSaved(expected) {
  const csv = await context.request.get(origin + '/export');
  assert.equal(csv.status(), 200);
  assert.match(csv.headers()['content-type'], /^text\/csv/);
  assert.equal(csv.headers()['content-disposition'], 'attachment; filename="sheet.csv"');
  assert.equal(await csv.text(), expected);
}

const confirmed = '3,5,8,"Café, ""tea"""\r\n"two\nlines",,5,\r\n';
try {
  const rejected = await context.request.post(origin + '/auth/start', {
    headers: { Origin: 'https://example.test', Accept: 'text/html' }, form: {}
  });
  assert.equal(rejected.status(), 403);
  await verifyHtml(rejected);
  assert.ok((await rejected.text()).includes(rejected.headers()['x-request-id']));

  const unauthenticated = await context.request.get(origin + '/export', { headers: { Accept: 'text/html' } });
  assert.equal(unauthenticated.status(), 401);
  await verifyHtml(unauthenticated);
  assert.ok((await unauthenticated.text()).includes(unauthenticated.headers()['x-request-id']));

  // Seed the issuer session only. Authorization, PKCE exchange and app cookie
  // creation still cross the real core issuer and app callback.
  await context.addCookies([{ name: '__Host-session', value: session,
    url: issuer, secure: true, httpOnly: true, sameSite: 'Lax' }]);
  await verifyHtml(await page.goto(origin));
  const authorizationStart = page.waitForResponse((response) =>
    response.url() === origin + '/auth/start' && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  assert.equal((await authorizationStart).status(), 303, 'Browser sign-in form did not redirect');
  await page.waitForURL(origin + '/');
  await cell(page, 'A1').waitFor();

  if (phase === 'save') {
    await edit(page, 'A1', '2');
    await edit(page, 'A2', '4');
    for (const [key, formula, result] of [
      ['B1', '=SUM(A1:A2)', '6'], ['B2', '=AVERAGE(A1:A2)', '3'], ['B3', '=MIN(A1:A2)', '2'],
      ['B4', '=MAX(A1:A2)', '4'], ['B5', '=COUNT(A1:A2)', '2'], ['C1', '=B1', '6']
    ]) {
      await edit(page, key, formula);
      await assertCell(page, key, result);
    }
    await save(page, 'Create sheet');
    await status(page).waitFor();
    await verifyHtml(await page.reload());
    await assertCell(page, 'C1', '6');
    await cell(page, 'C1').focus();
    await assertCell(page, 'C1', '=B1');

    const stale = await context.newPage();
    await stale.goto(origin);
    await status(stale).waitFor();
    await page.getByLabel('Import CSV').setInputFiles({
      name: 'synthetic.csv', mimeType: 'text/csv',
      buffer: Buffer.from('3,5,=SUM(A1:B1),"Café, ""tea"""\r\n"two\nlines",,=B1,\r\n')
    });
    await page.getByRole('button', { name: 'Replace grid with CSV' }).click();
    await status(page, 'Unsaved changes').waitFor();
    await assertCell(page, 'C1', '8');
    await assertCell(page, 'D1', 'Café, "tea"');
    await save(page);
    await status(page).waitFor();
    await verifyHtml(await page.reload());
    await assertCell(page, 'C1', '8');
    await assertCell(page, 'A2', 'two\nlines');
    await exportSaved(confirmed);

    await edit(stale, 'A1', 'stale');
    await save(stale);
    const conflict = stale.getByRole('alert').filter({ hasText: 'A newer revision exists.' });
    await conflict.waitFor();
    assert.match(await conflict.innerText(), /Request ID [a-f\d-]{36}/);
    await assertCell(stale, 'A1', 'stale');
    await exportSaved(confirmed);
  } else {
    await edit(page, 'A1', phase === 'interrupt' ? 'interrupted' : '9');
    await save(page);
    if (phase === 'interrupt') {
      const error = page.getByRole('alert').filter({ hasText: 'Save could not be confirmed.' });
      await error.waitFor();
      assert.match(await error.innerText(), /Request ID [a-f\d-]{36}/);
      await page.reload();
      await assertCell(page, 'A1', '3');
      await exportSaved(confirmed);
    } else {
      await status(page).waitFor();
      await page.reload();
      await assertCell(page, 'C1', '14');
      await exportSaved(confirmed.replace('3,5,8,', '9,5,14,'));
    }
  }
  console.log(JSON.stringify({ origin, sha, phase, result: 'pass' }));
} finally {
  await browser.close();
}
