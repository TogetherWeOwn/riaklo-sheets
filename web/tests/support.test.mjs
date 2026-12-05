import assert from 'node:assert/strict';
import { test } from 'node:test';
import wrangler from 'wrangler';

const { unstable_readConfig, unstable_startWorker } = wrangler;
const token = '00000000000000000000000000000000';
const requestIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const reportLink = '/support/report';
const supportLinks = ['/support', '/support/export', '/support/report'];

function requestId(response) {
  const id = response.headers.get('x-request-id');
  assert.match(id ?? '', requestIdPattern);
  return id;
}

function checkSecurity(response, { html = false, referrer = html ? 'strict-origin' : 'same-origin' } = {}) {
  for (const [name, value] of [
    ['strict-transport-security', 'max-age=31536000'],
    ['x-frame-options', 'DENY'],
    ['x-content-type-options', 'nosniff'],
    ['permissions-policy', 'camera=(), geolocation=(), microphone=()'],
    ['referrer-policy', referrer]
  ]) {
    assert.equal(response.headers.get(name), value, name);
  }
  const csp = response.headers.get('content-security-policy') ?? '';
  if (!html) {
    assert.equal(csp, "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'");
    return;
  }
  const directives = new Map(csp.split(';').map(directive => {
    const [name, ...sources] = directive.trim().split(/\s+/);
    return [name, sources];
  }));
  for (const name of ['default-src', 'base-uri', 'object-src', 'frame-ancestors']) {
    assert.deepEqual(directives.get(name), ["'none'"], name);
  }
  assert.deepEqual(directives.get('connect-src'), ["'self'", 'https://cloudflareinsights.com']);
  const scripts = directives.get('script-src') ?? [];
  const nonce = scripts[0]?.match(/^'nonce-([A-Za-z0-9+/_=-]+)'$/)?.[1];
  assert.ok(nonce);
  assert.ok(scripts.includes("'strict-dynamic'"));
  assert.ok(!scripts.includes("'unsafe-inline'"));
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  return nonce;
}

function checkRum(response, html) {
  const nonce = checkSecurity(response, { html: true });
  const scripts = [...html.matchAll(/<script\b[^>]*>/g)];
  assert.ok(scripts.length > 0);
  for (const [script] of scripts) assert.ok(script.includes(`nonce="${nonce}"`), 'HTML scripts share the CSP nonce');
  assert.equal(html.split('https://static.cloudflareinsights.com/beacon.min.js').length, 2);
  assert.match(html, new RegExp(`data-cf-beacon='{"token":"${token}"}'`));
}

async function startWorker(t, path, bindings) {
  const config = unstable_readConfig({ config: path });
  assert.equal(config.observability.enabled, true);
  assert.equal(config.observability.logs.enabled, true);
  assert.equal(config.observability.traces.enabled, true);
  assert.equal(config.observability.redact_query_string, true);
  assert.equal(config.observability.logs.invocation_logs, false);
  assert.equal(config.vars.SHEETS_TEST_ENABLED, 'false');
  assert.equal(config.workers_dev, false);
  if (path === 'wrangler.toml') {
    assert.equal(config.vars.SUPPORT_INTAKE_ENABLED, 'false');
    for (const profile of [config, unstable_readConfig({ config: path, env: 'production' })]) {
      const limiter = profile.ratelimits.find(binding => binding.name === 'SIGNIN_RATE_LIMIT');
      assert.deepEqual({ ...limiter?.simple }, { limit: 20, period: 60 });
    }
  }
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
    assert.ok(response.headers.get('content-security-policy')?.split('; ').includes("form-action 'self'"), path);
    const html = await response.text();
    checkRum(response, html);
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
    checkRum(response, html);
    assert.ok(html.includes(`>${id}</code>`), path);
    assert.ok(html.includes(`href="${reportLink}"`), path);
    assert.ok(html.includes('href="/support"'), path);
    const legacy = await get(reportLink + '?requestId=' + id + '&title=private-title', 'text/html', {
      redirect: 'manual'
    });
    assert.equal(legacy.status, 303);
    assert.equal(legacy.headers.get('location'), reportLink + '#');
    checkSecurity(legacy, { referrer: 'no-referrer' });
    assert.equal(await legacy.text(), '');
    const report = await get(reportLink);
    assert.equal(report.status, 200);
    const reportHtml = await report.text();
    checkRum(report, reportHtml);
    assert.ok(!reportHtml.includes(id) && !reportHtml.includes('private-title'), path);
    assert.ok(reportHtml.includes('Reports are currently closed.'));
  }

  const json = await get('/export', 'application/json');
  assert.equal(json.status, 404);
  checkSecurity(json);
  assert.equal((await json.json()).requestId, requestId(json));

  const plain = await get('/export', 'text/plain', { method: 'OPTIONS' });
  assert.equal(plain.status, 405);
  checkSecurity(plain);
  assert.match(await plain.text(), new RegExp(`Request ID ${requestId(plain)}`));

  const form = await get('/support/report', 'application/json', {
    method: 'POST', headers: { origin: origin.origin }
  });
  assert.equal(form.status, 405);
  checkSecurity(form);
  assert.equal((await form.json()).error.requestId, requestId(form));
});

test('support URLs discard queries before rendering', { timeout: 30_000 }, async (t) => {
  const worker = await startWorker(t, 'wrangler.toml');
  const origin = await worker.url;
  const diagnosticId = 'c0ffee00-c0ff-4000-8000-000000000221';
  const crafted = `?%72equestId=${diagnosticId}&requestId=duplicate&title=%ZZ&next=%2F%2Fexample.test`;
  for (const [path, query, method] of [
    ['/support', crafted, 'GET'],
    ['/support/', crafted, 'HEAD'],
    [reportLink, crafted, 'GET'],
    ['/%73upport', crafted, 'GET'],
    ['/support%2F', crafted, 'GET'],
    ['/%2573upport%252freport', crafted, 'GET'],
    ['/SuPpOrT/Report', crafted, 'GET'],
    ['/support', '?', 'GET']
  ]) {
    const response = await worker.fetch(new URL(path + query, origin), { method, redirect: 'manual' });
    assert.equal(response.status, 303, path);
    assert.equal(response.headers.get('location'), path + '#', path);
    checkSecurity(response, { referrer: 'no-referrer' });
    assert.equal(response.headers.get('cache-control'), 'no-store', path);
    assert.notEqual(requestId(response), diagnosticId, path);
    assert.equal(await response.text(), '', path);
  }
  const rejected = await worker.fetch(new URL('/support%2Freport' + crafted, origin), {
    method: 'POST', redirect: 'manual'
  });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.headers.get('location'), null);
  assert.equal(await rejected.text(), `Use the support page URL.\nRequest ID ${requestId(rejected)}`);
});

test('enabled report page links to the shared core form', { timeout: 30_000 }, async (t) => {
  const core = 'https://ts-riaklo-support-web.example.workers.dev';
  const worker = await startWorker(t, 'wrangler.toml', {
    SUPPORT_INTAKE_ENABLED: { type: 'plain_text', value: 'true' },
    SUPPORT_REPORT_ORIGIN: { type: 'plain_text', value: core }
  });
  const response = await worker.fetch(new URL(reportLink, await worker.url));
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(html.includes(`href="${core}${reportLink}"`));
  assert.ok(!html.includes('Reports are currently closed.'));
});

test('private API errors preserve the web request ID or generate one', { timeout: 30_000 }, async (t) => {
  const worker = await startWorker(t, '../workers/api/wrangler.toml');
  const url = new URL('/sheet', await worker.url);
  const knownId = 'c0ffee00-c0ff-4000-8000-000000000001';
  const propagated = await worker.fetch(url, { headers: { 'x-request-id': knownId } });
  assert.equal(propagated.status, 404);
  checkSecurity(propagated);
  assert.equal(requestId(propagated), knownId);
  assert.match(await propagated.text(), new RegExp(`Request ID ${knownId}`));

  const generated = await worker.fetch(url, { headers: { 'x-request-id': 'invalid' } });
  assert.equal(generated.status, 404);
  checkSecurity(generated);
  assert.notEqual(requestId(generated), knownId);
  assert.match(await generated.text(), new RegExp(`Request ID ${requestId(generated)}`));
});
