import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { EncryptJWT } from 'jose';
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare';

const app = 'sheets';
const origin = `https://ts-reliability-${app}-web.example.workers.dev`;
const issuer = 'https://ts-reliability-core.example.workers.dev';
const cookie = '__Host-sheet-session';
const bundle = resolve(process.env.RELIABILITY_WEB_BUNDLE);

// Capture writes from the built Worker with a request-scoped fake dataset.
const captureWorker = `
import { withEnv } from 'cloudflare:workers';
import app from './worker.js';
export { RequestLog } from './worker.js';
export default {
  fetch(request, env, ctx) {
    const points = [];
    const dataset = { writeDataPoint(point) { points.push(point); } };
    const bindings = { ...env, RELIABILITY_REQUESTS: dataset };
    if (request.headers.has('x-test-unexpected-error')) {
      Object.defineProperty(bindings, 'SHEETS_READ_ONLY', {
        get() { throw new Error('Synthetic failure after session verification'); }
      });
    }
    return withEnv(bindings, async () => {
      const response = await app.fetch(request, env, ctx);
      const captured = new Response(response.body, response);
      captured.headers.set('x-test-reliability-points', JSON.stringify(points));
      return captured;
    });
  }
};`;

test('measures a signed-in navigation failure carried in an HTTP 200 response', async (t) => {
  const key = randomBytes(32);
  const errorPage = (await readdir(bundle)).find((name) => name.endsWith('-error.html'));
  assert.ok(errorPage);
  const mf = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: bundle,
    modules: [
      { type: 'ESModule', path: resolve(bundle, 'capture-worker.mjs'), contents: captureWorker },
      { type: 'ESModule', path: resolve(bundle, 'worker.js') },
      { type: 'Text', path: resolve(bundle, errorPage) }
    ],
    compatibilityDate: '2026-12-04',
    compatibilityFlags: ['enable_ctx_exports'],
    bindings: {
      SHEETS_TEST_ENABLED: 'true', SHEETS_ORIGIN: origin, SHEETS_COOKIE_KEY: key.toString('base64url'),
      CORE_ISSUER: issuer, CORE_CLIENT_ID: 'fixture', RELIABILITY_SIGNALS_ENABLED: 'true'
    },
    serviceBindings: {
      ASSETS: () => new Response(null, { status: 404 }),
      SHEETS: (request) => {
        switch (request.headers.get('x-sheet-subject')) {
          case 'healthy': return Response.json(null);
          case 'failed': return new Response(null, { status: 503 });
          default: return new Response('invalid storage response');
        }
      },
      CORE_AUTH: (request) => {
        const subject = request.headers.get('authorization')?.replace(/^Bearer /, '');
        if (!subject || subject === 'revoked') return new Response(null, { status: 401 });
        if (new URL(request.url).pathname === '/api/v1/account-session') {
          return Response.json({ sub: subject, account_id: subject, delete_after: null });
        }
        return Response.json({ account_id: subject, apps: [app], export_apps: [app] });
      }
    }
  }));
  t.after(() => mf.dispose());

  const cases = [
    { subject: 'healthy', path: '/', http: 200, metric: 200 },
    { subject: 'failed', path: '/', http: 503, metric: 503 },
    { subject: 'failed', path: '/__data.json', http: 200, metric: 503 },
    { subject: 'invalid-body', path: '/__data.json', http: 200, metric: 503 },
    { subject: 'healthy', path: '/__data.json', http: 200, metric: 500, unexpected: true },
    { subject: 'revoked', path: '/', http: 200 },
    { path: '/__data.json', http: 200 }
  ];
  for (const { subject, path, http, metric, unexpected } of cases) {
    const headers = { accept: path === '/' ? 'text/html' : 'application/json' };
    if (unexpected) headers['x-test-unexpected-error'] = 'true';
    if (subject) {
      const token = await new EncryptJWT({ subject, token: subject }).setAudience(cookie)
        .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' }).setExpirationTime('5m').encrypt(key);
      headers.cookie = `${cookie}=${token}`;
    }
    const response = await mf.dispatchFetch(`${origin}${path}`, { headers });
    assert.equal(response.status, http, `${subject ?? 'guest'} ${path}`);
    const expected = metric ? [{ indexes: ['signed_in'], doubles: [metric] }] : [];
    assert.deepEqual(JSON.parse(response.headers.get('x-test-reliability-points')), expected, `${subject ?? 'guest'} ${path}`);
    await response.body?.cancel();
  }
});
