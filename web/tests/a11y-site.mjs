import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import axe from 'axe-core';
import { EncryptJWT } from 'jose';
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare';
import { chromium } from 'playwright';
import { unstable_splitSqlQuery } from 'wrangler';

const lane = 'sheetsa11y';
const localHost = 'ts-riaklo-' + lane + '-web.example.workers.dev';
const issuer = 'https://ts-riaklo-' + lane + '-core.example.workers.dev';
const storageOrigin = 'https://storage.example.test';
const cookieName = '__Host-sheet-session';
const subject = 'accessibility-fixture';

async function localSite(origin, key, token) {
  const bundle = resolve(process.env.A11Y_BUNDLE ?? '.svelte-kit/a11y-worker');
  const assets = resolve(process.env.A11Y_ASSETS ?? '.svelte-kit/cloudflare/client');
  const api = resolve(process.env.A11Y_API ?? '../workers/api/build');
  const migrations = resolve(process.env.A11Y_MIGRATIONS ?? '../workers/api/migrations');
  const compatibilityDate = '2026-12-04';
  const bodies = new Map();
  const worker = new Miniflare(convertV4MiniflareOptions({
    workers: [
      {
        name: 'web',
        modulesRoot: bundle,
        modules: [
          { type: 'ESModule', path: resolve(bundle, 'worker.js') },
          ...(await readdir(bundle)).filter(name => name.endsWith('.html')).map(name => ({
            type: 'Text', path: resolve(bundle, name)
          }))
        ],
        compatibilityDate,
        assets: {
          directory: assets, binding: 'ASSETS',
          routerConfig: { has_user_worker: true },
          run_worker_first: ['/*', '!/_app/*']
        },
        bindings: {
          APP_NAME: 'Editor fixture', CF_WEB_ANALYTICS_TOKEN: '0'.repeat(32),
          GIT_SHA: process.env.A11Y_SHA ?? '',
          SHEETS_TEST_ENABLED: 'true', SHEETS_ORIGIN: origin, SHEETS_COOKIE_KEY: key,
          CORE_ISSUER: issuer, CORE_CLIENT_ID: 'accessibility-fixture'
        },
        serviceBindings: {
          SHEETS: 'api',
          CORE_AUTH: request => {
            if (request.headers.get('authorization') !== 'Bearer ' + token) {
              return new Response(null, { status: 401 });
            }
            const account_id = 'fixture-account';
            const url = new URL(request.url);
            assert.equal(url.origin, issuer);
            assert.equal(request.method, 'GET');
            if (url.pathname === '/api/v1/account-session') {
              return Response.json({ sub: subject, account_id, delete_after: null });
            }
            assert.equal(url.pathname, '/billing/v1/entitlements');
            return Response.json({ account_id, apps: ['sheets'], export_apps: ['sheets'] });
          }
        }
      },
      {
        name: 'api',
        modulesRoot: api,
        modules: [
          { type: 'ESModule', path: resolve(api, 'index.js') },
          { type: 'CompiledWasm', path: resolve(api, 'index_bg.wasm') }
        ],
        compatibilityDate,
        bindings: {
          SHEETS_TEST_ENABLED: 'true', CORE_ISSUER: issuer, TEST_LANE: lane,
          KOFRA_ENDPOINT: storageOrigin, KOFRA_REGION: 'test', KOFRA_BUCKET: 'fixture',
          KOFRA_ACCESS_KEY_ID: 'fixture-id', KOFRA_SECRET_ACCESS_KEY: 'fixture-key'
        },
        d1Databases: ['SHEETS_DB'],
        outboundService: async request => {
          const url = new URL(request.url);
          assert.equal(url.origin, storageOrigin);
          if (request.method === 'PUT') {
            bodies.set(url.pathname, await request.arrayBuffer());
            return new Response(null, { status: 200 });
          }
          assert.equal(request.method, 'GET');
          return new Response(bodies.get(url.pathname), { status: bodies.has(url.pathname) ? 200 : 404 });
        }
      }
    ]
  }));
  try {
    const db = await worker.getD1Database('SHEETS_DB', 'api');
    for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const statements = unstable_splitSqlQuery(await readFile(resolve(migrations, name), 'utf8'));
      await db.batch(statements.map(statement => db.prepare(statement)));
    }
    return worker;
  } catch (error) {
    await worker.dispose();
    throw error;
  }
}

async function localHttps() {
  const certificates = await mkdtemp(resolve(tmpdir(), 'editor-a11y-'));
  const key = resolve(certificates, 'key.pem');
  const cert = resolve(certificates, 'cert.pem');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-days', '1', '-subj', '/CN=' + localHost, '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const server = createServer({ key: await readFile(key), cert: await readFile(cert) });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server;
  } finally {
    await rm(certificates, { recursive: true, force: true });
  }
}

export async function runEditorAudit(exercise) {
  const hosted = process.env.A11Y_URL;
  const sha = process.env.A11Y_SHA;
  if (hosted) {
    assert.match(hosted, /^https:\/\/ts-riaklo-sheets[a-z0-9]+-web\.[a-z0-9-]+\.workers\.dev$/);
    assert.match(sha ?? '', /^[a-f0-9]{40}$/);
  }

  const { key, token } = hosted
    ? JSON.parse(await readFile(process.env.A11Y_SESSION_FIXTURE, 'utf8'))
    : { key: randomBytes(32).toString('base64url'), token: randomBytes(32).toString('base64url') };
  assert.match(key ?? '', /^[A-Za-z0-9_-]{43}$/);
  assert.ok(typeof token === 'string' && token.length > 0, 'Missing synthetic core token');
  const server = hosted ? undefined : await localHttps();
  const origin = hosted ?? 'https://' + localHost + ':' + server.address().port;
  const violations = [];
  let worker;
  let browser;
  let context;
  try {
    if (server) {
      worker = await localSite(origin, key, token);
      // Serve native downloads over HTTPS and keep the app's origin and secure-cookie checks in use.
      server.on('request', async (request, outgoing) => {
        try {
          const response = await worker.dispatchFetch(origin + request.url, {
            method: request.method, headers: request.headers, redirect: 'manual',
            body: ['GET', 'HEAD'].includes(request.method) ? undefined : await buffer(request)
          });
          outgoing.writeHead(response.status, Object.fromEntries(response.headers));
          outgoing.end(Buffer.from(await response.arrayBuffer()));
        } catch (error) {
          outgoing.destroy(error);
        }
      });
    }
    browser = await chromium.launch({ args: server ? ['--host-resolver-rules=MAP ' + localHost + ' 127.0.0.1'] : [] });
    context = await browser.newContext({
      viewport: { width: 320, height: 800 }, reducedMotion: 'reduce', ignoreHTTPSErrors: !!server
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

    async function open(path = '/') {
      const response = await page.goto(origin + path);
      assert.equal(response.status(), 200, path);
      if (sha) assert.equal(response.headers()['x-app-revision'], sha);
    }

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

    const cookie = await new EncryptJWT({ subject, token })
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
      .setAudience(cookieName)
      .setExpirationTime('10m')
      .encrypt(Buffer.from(key, 'base64url'));
    await context.addCookies([{ name: cookieName, value: cookie, url: origin, secure: true, httpOnly: true }]);
    await open();
    await exercise({ page, context, open, audit, holdNextSave });
    await open('/support/export');
    await audit('Export help');
  } finally {
    await context?.unrouteAll({ behavior: 'wait' });
    await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    await worker?.dispose();
  }
  assert.deepEqual(violations, []);
  console.log(JSON.stringify({ origin, sha, viewport: 320, result: 'axe, keyboard, editing and export passed' }));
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
