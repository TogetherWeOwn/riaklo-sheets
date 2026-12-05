import assert from 'node:assert/strict';
import { test } from 'node:test';
import wrangler from 'wrangler';

const { unstable_readConfig, unstable_startWorker } = wrangler;
const token = '00000000000000000000000000000000';
const requestIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const reportLink = '/support/report?requestId=';
const supportLinks = ['/support', '/support/export', '/support/report'];

function requestId(response) {
  const id = response.headers.get('x-request-id');
  assert.match(id ?? '', requestIdPattern);
  return id;
}

function checkRum(html) {
  assert.equal(html.split('https://static.cloudflareinsights.com/beacon.min.js').length, 2);
  assert.match(html, new RegExp(`data-cf-beacon='{"token":"${token}"}'`));
}

async function startWorker(t, path, bindings) {
  const config = unstable_readConfig({ config: path });
  assert.equal(config.observability.enabled, true);
  assert.equal(config.observability.logs.enabled, true);
  assert.equal(config.observability.traces.enabled, true);
  assert.equal(config.vars.SHEETS_TEST_ENABLED, 'false');
  assert.equal(config.workers_dev, false);
  assert.deepEqual(config.routes, []);

  // The Rust bundle is built before this smoke runs.
  const worker = await unstable_startWorker({
    config: { ...config, build: {} },
    bindings,
    dev: {
      persist: false,
      watch: false,
      inspector: false,
      server: { hostname: '127.0.0.1', port: 0 }
    }
  });
  t.after(() => worker.dispose());
  return worker;
}

test('public help and web errors include the expected references and RUM', { timeout: 30_000 }, async (t) => {
  const worker = await startWorker(t, 'wrangler.toml', {
    CF_WEB_ANALYTICS_TOKEN: { type: 'plain_text', value: token }
  });
  const origin = await worker.url;
  const get = (path, accept = 'text/html', init = {}) =>
    worker.fetch(new URL(path, origin), { ...init, headers: { accept, ...init.headers } });

  for (const path of ['/', ...supportLinks]) {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    const html = await response.text();
    checkRum(html);
    const footer = html.match(/<footer[\s\S]*?<\/footer>/)?.[0] ?? '';
    for (const link of supportLinks) assert.ok(footer.includes(`href="${link}"`), path);
    if (path === '/') assert.ok(html.includes(`<code>${requestId(response)}</code>`));
  }

  for (const [path, status, init] of [
    ['/missing-page', 404, {}],
    ['/export', 404, {}],
    ['/support/report', 403, { method: 'POST', headers: { origin: 'https://invalid.example' } }]
  ]) {
    const response = await get(path, 'text/html', init);
    assert.equal(response.status, status, path);
    const id = requestId(response);
    const html = await response.text();
    checkRum(html);
    assert.ok(html.includes(`>${id}</code>`), path);
    assert.ok(html.includes(`href="${reportLink}${id}"`), path);
    assert.ok(html.includes('href="/support"'), path);
    const report = await get(reportLink + id);
    assert.equal(report.status, 200);
    const reportHtml = await report.text();
    checkRum(reportHtml);
    assert.ok(reportHtml.includes(`<code>${id}</code>`), path);
    assert.ok(reportHtml.includes('Reports are currently closed.'));
  }

  const invalid = await get(reportLink + 'invalid-request-id');
  assert.ok(!(await invalid.text()).includes('<code>invalid-request-id</code>'));

  const json = await get('/export', 'application/json');
  assert.equal(json.status, 404);
  assert.equal((await json.json()).requestId, requestId(json));

  const plain = await get('/export', 'text/plain', { method: 'OPTIONS' });
  assert.equal(plain.status, 405);
  assert.match(await plain.text(), new RegExp(`Request ID ${requestId(plain)}`));

  const form = await get('/support/report', 'application/json', {
    method: 'POST', headers: { origin: origin.origin }
  });
  assert.equal(form.status, 405);
  assert.equal((await form.json()).error.requestId, requestId(form));
});

test('private API errors preserve the web request ID or generate one', { timeout: 30_000 }, async (t) => {
  const worker = await startWorker(t, '../workers/api/wrangler.toml');
  const url = new URL('/sheet', await worker.url);
  const knownId = 'c0ffee00-c0ff-4000-8000-000000000001';
  const propagated = await worker.fetch(url, { headers: { 'x-request-id': knownId } });
  assert.equal(propagated.status, 404);
  assert.equal(requestId(propagated), knownId);
  assert.match(await propagated.text(), new RegExp(`Request ID ${knownId}`));

  const generated = await worker.fetch(url, { headers: { 'x-request-id': 'invalid' } });
  assert.equal(generated.status, 404);
  assert.notEqual(requestId(generated), knownId);
  assert.match(await generated.text(), new RegExp(`Request ID ${requestId(generated)}`));
});
