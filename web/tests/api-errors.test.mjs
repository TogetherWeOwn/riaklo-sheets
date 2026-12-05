import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

const bundle = resolve(process.env.SHEETS_API_BUNDLE ?? '../workers/api/build');

const api = (name, lane) => ({
  name,
  modulesRoot: bundle,
  modules: [
    { type: 'ESModule', path: resolve(bundle, 'index.js') },
    { type: 'CompiledWasm', path: resolve(bundle, 'index_bg.wasm') }
  ],
  compatibilityDate: '2026-12-04',
  bindings: {
    SHEETS_TEST_ENABLED: 'true',
    CORE_ISSUER: 'https://ts-riaklo-sheetserrors-core.example.workers.dev',
    TEST_LANE: lane
  },
  // No migrations: every query fails with a D1 error that names the missing table.
  d1Databases: ['SHEETS_DB']
});

test('API failures log the request ID, route and a fixed cause', async () => {
  const logs = [];
  const mf = new Miniflare(convertV4MiniflareOptions({
    handleStructuredLogs: log => logs.push(log),
    workers: [api('api', 'sheetserrors'), api('misconfigured', 'INVALID')]
  }));
  try {
    const call = async (path, init, worker = 'api') => {
      const requestId = randomUUID();
      const response = await (await mf.getWorker(worker)).fetch(`https://sheets.internal${path}`, {
        ...init,
        headers: { 'x-request-id': requestId, ...init?.headers }
      });
      assert.equal(response.headers.get('x-request-id'), requestId);
      assert.match(await response.text(), new RegExp(`Request ID ${requestId}$`));
      return { requestId, status: response.status };
    };
    const entry = async requestId => {
      // workerd delivers logs asynchronously; allow for a slow CI runner.
      for (const until = Date.now() + 10_000; Date.now() < until;) {
        const found = logs.find(log => log.message.includes(requestId));
        if (found) return found;
        await new Promise(done => setTimeout(done, 20));
      }
      assert.fail(`no log for ${requestId}`);
    };

    const failed = await call('/admission', { method: 'POST', headers: { 'x-sheet-subject': 'fixture' } });
    assert.equal(failed.status, 503);
    const error = await entry(failed.requestId);
    assert.equal(error.level, 'error');
    for (const field of ['sheet_request_failed', 'status: 503', "method: 'POST'", "route: '/admission'", "cause: 'D1 request failed'"]) {
      assert.ok(error.message.includes(field), `${field} in ${error.message}`);
    }
    // D1 messages can echo request data, so only the error kind is logged.
    assert.doesNotMatch(error.message, /no such table|admissions/i);

    const rejected = await call('/sheet?draft=private', { headers: {} });
    assert.equal(rejected.status, 401);
    const warning = await entry(rejected.requestId);
    assert.equal(warning.level, 'warn');
    assert.ok(warning.message.includes("route: '/sheet'"), warning.message);
    assert.doesNotMatch(warning.message, /cause|draft=private/);

    const unknown = await call('/private-path-segment', {});
    assert.equal(unknown.status, 404);
    assert.ok((await entry(unknown.requestId)).message.includes("route: '/:other'"));
    assert.ok(logs.every(log => !log.message.includes('private-path-segment')));

    // Application failures log their own fixed message.
    const invalid = await call('/admission', { method: 'POST', headers: { 'x-sheet-subject': 'fixture' } }, 'misconfigured');
    assert.equal(invalid.status, 503);
    assert.ok((await entry(invalid.requestId)).message.includes("cause: 'Invalid lane'"));
  } finally {
    await mf.dispose();
  }
});
