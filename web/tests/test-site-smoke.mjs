import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { chromium } from 'playwright';

const [origin, issuer, sha, phase = 'save'] = process.argv.slice(2);
assert.match(origin, /^https:\/\/ts-[a-z\d-]+-web\.[a-z\d-]+\.workers\.dev$/);
assert.match(issuer, /^https:\/\/ts-[a-z\d-]+-issuer\.[a-z\d-]+\.workers\.dev$/);
assert.match(sha, /^[a-f\d]{40}$/);
assert.ok(['save', 'interrupt', 'recover', 'measure', 'reliability'].includes(phase));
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
const snapshot = (target) => target.locator('input[name="body"]').inputValue();
const revision = (target) => target.locator('input[name="revision"]').inputValue();
const sha256 = (body) => createHash('sha256').update(body).digest('hex');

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

async function reloadConfirmed(target, expectedRevision, expectedHash) {
  await verifyHtml(await target.reload());
  await status(target).waitFor();
  assert.equal(await revision(target), expectedRevision, 'Reloaded revision changed');
  assert.equal(sha256(await snapshot(target)), expectedHash, 'Reloaded snapshot hash differs');
}

async function saveConfirmed(target, label, reload = true) {
  const expectedHash = sha256(await snapshot(target));
  const previous = await revision(target);
  const reads = [];
  const watchRead = (request) => {
    const url = new URL(request.url());
    if (url.origin === origin && request.method() === 'GET'
      && (request.isNavigationRequest() || url.pathname === '/__data.json')) reads.push(url.pathname);
  };
  const start = performance.now();
  target.on('request', watchRead);
  try {
    await save(target, label);
    const failure = target.getByRole('alert').filter({ hasText: /Save could not be confirmed|A newer revision exists/ });
    await status(target).or(failure).first().waitFor();
    if (await failure.isVisible()) throw new Error(await failure.innerText());
    assert.deepEqual(reads, [], 'Save confirmation reloaded the page or its data');
  } finally {
    target.off('request', watchRead);
  }
  const durationMs = performance.now() - start;
  const confirmedRevision = await revision(target);
  assert.ok(confirmedRevision && confirmedRevision !== previous, 'Save did not advance the revision');
  assert.equal(sha256(await snapshot(target)), expectedHash, 'Confirmation changed the draft');
  if (reload) await reloadConfirmed(target, confirmedRevision, expectedHash);
  return { confirmedRevision, expectedHash, durationMs };
}

async function abortUpload(target) {
  const draft = JSON.parse(await snapshot(target));
  draft.cells.A1 = 'Aborted upload';
  const prefix = new URLSearchParams({ body: JSON.stringify(draft), revision: await revision(target) }).toString();
  const cookie = (await context.cookies(origin)).map(({ name, value }) => `${name}=${value}`).join('; ');
  assert.ok(cookie, 'Missing signed-in app session');
  // Withhold the final field, even though the form prefix can already parse.
  await new Promise((resolve, reject) => {
    const aborted = new Error('Deliberately interrupted upload');
    const request = httpsRequest(origin + '/?/save', {
      method: 'POST',
      headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(prefix + '&complete=1') }
    }, (response) => {
      request.destroy(new Error(`Incomplete upload received a response (${response.statusCode})`));
    });
    const deadline = setTimeout(() => request.destroy(new Error('Upload did not connect')), 10_000);
    request.on('error', (error) => error === aborted ? resolve() : reject(error));
    request.once('close', () => clearTimeout(deadline));
    request.write(prefix, () => setTimeout(() => request.destroy(aborted), 250));
  });
}

async function exportSaved(expected) {
  const csv = await context.request.get(origin + '/export');
  assert.equal(csv.status(), 200);
  assert.match(csv.headers()['content-type'], /^text\/csv/);
  assert.equal(csv.headers()['content-disposition'], 'attachment; filename="sheet.csv"');
  assert.equal(await csv.text(), expected);
}

const confirmed = '3,5,8,"Café, ""tea"""\r\n"two\nlines",,5,\r\n';
const evidence = { origin, sha, phase, result: 'pass' };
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
  const authorization = await authorizationStart;
  assert.equal(authorization.status(), 303, 'Browser sign-in form did not redirect');
  const authorizationUrl = new URL(authorization.headers().location);
  assert.equal(authorizationUrl.origin, issuer);
  assert.equal(authorizationUrl.pathname, '/authorize');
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
    const created = await saveConfirmed(page, 'Create sheet', false);
    const readOnly = await browser.newContext({ javaScriptEnabled: false });
    try {
      await readOnly.addCookies(await context.cookies(origin));
      const viewer = await readOnly.newPage();
      await viewer.goto(origin);
      assert.equal(await cell(viewer, 'A1').inputValue(), '2');
      assert.equal(await cell(viewer, 'A1').isEditable(), false);
      assert.equal(await viewer.getByRole('button', { name: 'Save changes', exact: true }).isEnabled(), false);
    } finally {
      await readOnly.close();
    }
    await assertCell(page, 'C1', '6');
    await cell(page, 'C1').focus();
    await assertCell(page, 'C1', '=B1');

    const stale = await context.newPage();
    await stale.goto(origin);
    await status(stale).waitFor();
    assert.equal(await revision(stale), created.confirmedRevision);
    assert.equal(sha256(await snapshot(stale)), created.expectedHash);
    await page.getByLabel('Import CSV').setInputFiles({
      name: 'synthetic.csv', mimeType: 'text/csv',
      buffer: Buffer.from('3,5,=SUM(A1:B1),"Café, ""tea"""\r\n"two\nlines",,=B1,\r\n')
    });
    await page.getByRole('button', { name: 'Replace grid with CSV' }).click();
    await status(page, 'Unsaved changes').waitFor();
    await assertCell(page, 'C1', '8');
    await assertCell(page, 'D1', 'Café, "tea"');
    const winner = await saveConfirmed(page);
    await assertCell(page, 'C1', '8');
    await assertCell(page, 'A2', 'two\nlines');
    await exportSaved(confirmed);

    await edit(stale, 'B2', 'second-tab edit');
    const rejectedHash = sha256(await snapshot(stale));
    await save(stale);
    const conflict = stale.getByRole('alert').filter({ hasText: 'A newer revision exists.' });
    await conflict.waitFor();
    assert.match(await conflict.innerText(), /Request ID [a-f\d-]{36}/);
    assert.equal(await status(stale).isVisible(), false, 'Conflict was shown as saved');
    assert.equal(sha256(await snapshot(stale)), rejectedHash, 'Conflict replaced the local draft');
    await exportSaved(confirmed);

    await stale.getByRole('link', { name: 'Reopen saved sheet' }).click();
    await reloadConfirmed(stale, winner.confirmedRevision, winner.expectedHash);
    await edit(stale, 'B2', 'second-tab edit');
    await saveConfirmed(stale);
    // Restore the fixture used by the separately invoked interruption phase.
    await edit(stale, 'B2', '');
    const baseline = await saveConfirmed(stale);
    await abortUpload(stale);
    await reloadConfirmed(stale, baseline.confirmedRevision, baseline.expectedHash);
    await exportSaved(confirmed);
    evidence.confirmedSha256 = baseline.expectedHash;
  } else if (phase === 'reliability') {
    await edit(page, 'A1', '14');
    await edit(page, 'A2', '7');
    await edit(page, 'A3', '=SUM(A1:A2)');
    await saveConfirmed(page, (await revision(page)) ? 'Save changes' : 'Create sheet');
    await edit(page, 'A1', '15');
    const draftHash = sha256(await snapshot(page));
    const isSave = (url) => url.origin === origin && url.search.startsWith('?/save');
    const held = Promise.withResolvers();
    await page.route(isSave, (route) => { held.resolve(route); }, { times: 1 });
    await save(page);
    const route = await held.promise;
    await Promise.all([page.reload(), route.abort().catch(() => {})]);
    const recovered = page.getByRole('alert').filter({ hasText: 'Your previous save was interrupted' });
    await recovered.waitFor();
    assert.match(await recovered.innerText(), /Editor request ID [a-f\d-]{36}/);
    assert.equal(sha256(await snapshot(page)), draftHash);
    await saveConfirmed(page, 'Retry save');
    await assertCell(page, 'A3', '22');

    await edit(page, 'A1', '16');
    await page.route(isSave, async (intercepted) => {
      const response = await intercepted.fetch();
      assert.equal((await response.json()).type, 'success');
      await intercepted.abort('failed');
    }, { times: 1 });
    await save(page);
    await saveConfirmed(page, 'Retry save');
    await assertCell(page, 'A3', '23');
  } else if (phase === 'interrupt') {
    const confirmedRevision = await revision(page);
    const expectedHash = sha256(await snapshot(page));
    await exportSaved(confirmed);
    await edit(page, 'A1', 'interrupted');
    await save(page);
    const error = page.getByRole('alert').filter({ hasText: 'Save could not be confirmed.' });
    await error.waitFor();
    assert.match(await error.innerText(), /Request ID [a-f\d-]{36}/);
    assert.equal(await status(page).isVisible(), false, 'Interrupted save was shown as saved');
    await assertCell(page, 'A1', 'interrupted');
    await reloadConfirmed(page, confirmedRevision, expectedHash);
    await exportSaved(confirmed);
    evidence.confirmedSha256 = expectedHash;
  } else if (phase === 'recover') {
    await edit(page, 'A1', '9');
    const recovered = await saveConfirmed(page);
    await assertCell(page, 'C1', '14');
    await exportSaved(confirmed.replace('3,5,8,', '9,5,14,'));
    evidence.confirmedSha256 = recovered.expectedHash;
  } else {
    const durations = [];
    for (let sample = 1; sample <= 20; sample++) {
      await edit(page, 'A1', String(100 + sample));
      durations.push((await saveConfirmed(page)).durationMs);
    }
    durations.sort((left, right) => left - right);
    evidence.samples = durations.length;
    evidence.p95Ms = Number(durations[Math.ceil(durations.length * .95) - 1].toFixed(1));
  }
  console.log(JSON.stringify(evidence));
} finally {
  await browser.close();
}
