import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { EncryptJWT } from 'jose';

const lane = 'sheetsperm';
const cookieName = '__Host-sheet-session';
const marker = 'Private synthetic sheet';
const grid = (text) => JSON.stringify({ rows: 1, columns: 1, cells: { A1: text } });
const save = (text, revision = '') => new URLSearchParams({ body: grid(text), revision });
const draftCsv = JSON.stringify([['Draft fixture']]);
const uuid = '[a-f0-9-]{36}';

async function matrixClient(origin, fetchWorker, fixtures) {
  const cookies = new Map();
  for (const [member, token] of Object.entries(fixtures.tokens)) {
    const value = await new EncryptJWT({ subject: member === 'mismatched' ? 'owner' : member, token })
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
      .setAudience(cookieName)
      .setExpirationTime('5m')
      .encrypt(Buffer.from(fixtures.key, 'base64url'));
    cookies.set(member, `${cookieName}=${value}`);
  }
  return async (path, member, status, body) => {
    const cookie = cookies.get(member);
    const response = await fetchWorker(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'manual',
      headers: {
        accept: 'text/html',
        ...(cookie && { cookie }),
        ...(body !== undefined && { origin }),
        // Public headers must never be treated as the authenticated subject.
        'x-sheet-subject': 'owner'
      },
      body
    });
    let text = await response.text();
    assert.equal(response.status, status, `${member ?? 'anonymous'} ${path}: ${text.slice(0, 250)}`);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    if (fixtures.sha) assert.equal(response.headers.get('x-app-revision'), fixtures.sha);
    if (status >= 400) {
      const id = response.headers.get('x-request-id');
      assert.match(id ?? '', new RegExp(`^${uuid}$`));
      assert.ok(text.includes(id), 'Denial must show the request ID');
      assert.equal(response.headers.get('content-disposition'), null);
      text = text.replaceAll(id, 'REQUEST_ID').replace(/nonce="[^"]*"/g, 'nonce=""');
    }
    return { text, response };
  };
}

function revision(html) {
  const value = html.match(new RegExp(`name="revision" value="(${uuid})"`))?.[1];
  assert.ok(value, 'Saved revision is present');
  return value;
}

async function permissionMatrix(call, { legacyId, storageRequests } = {}) {
  if (legacyId) {
    const legacy = await call(`/?sheet=${legacyId}`, 'owner', 200);
    assert.ok(legacy.text.includes('Legacy fixture'));
    await call(`/?/save&sheet=${legacyId}`, 'owner', 303, save(marker, legacyId));
  } else {
    await call('/?/save', 'owner', 303, save(marker));
  }
  const first = await call('/', 'owner', 200);
  assert.ok(first.text.includes(marker));
  const id = first.text.match(new RegExp(`href="/export\\?sheet=(${uuid})"`))?.[1];
  assert.ok(id, 'The saved CSV link addresses the sheet');
  if (legacyId) assert.equal(id, legacyId, 'Migration preserves the assigned sheet ID across edits');

  const read = `/?sheet=${id}`;
  const edit = `/?/save&sheet=${id}`;
  const csv = `/export?sheet=${id}`;
  const upload = `/import?sheet=${id}`;
  const oldRevision = revision(first.text);
  await call(edit, 'owner', 303, save(marker + ' edited', oldRevision));
  const edited = await call(read, 'owner', 200);
  assert.ok(edited.text.includes(marker + ' edited'));
  assert.notEqual(revision(edited.text), oldRevision);
  await call(edit, 'owner', 409, save('Stale edit', oldRevision));

  for (const [body, expected] of [[undefined, marker + ' edited'], [draftCsv, 'Draft fixture']]) {
    const download = await call(csv, 'owner', 200, body);
    assert.equal(download.text.trimEnd(), expected);
    assert.equal(download.response.headers.get('content-disposition'), 'attachment; filename="sheet.csv"');
    assert.match(download.response.headers.get('content-type'), /^text\/csv\b/);
  }
  assert.deepEqual(JSON.parse((await call(upload, 'owner', 200, 'Imported')).text), [['Imported']]);
  await call('/?/save', 'other', 303, save('Other member sheet'));

  const beforeDenials = storageRequests?.();
  const missing = randomUUID();
  const edits = save('Foreign edit', revision(edited.text));
  for (const [route, body] of [[read], [edit, edits], [csv], [csv, draftCsv], [upload, 'Imported']]) {
    const foreign = await call(route, 'other', 403, body);
    assert.ok(!foreign.text.includes(marker));
    const absent = await call(route.replace(id, missing), 'other', 403, body);
    assert.equal(foreign.text, absent.text, 'Foreign and missing sheet IDs use the same denial');
    const anonymous = await call(route, null, 401, body);
    const revoked = await call(route, 'revoked', 401, body);
    const unentitled = await call(route, 'unentitled', 403, body);
    for (const result of [anonymous, revoked, unentitled]) assert.ok(!result.text.includes(marker));
  }
  await call(`/export?sheet=${id}&sheet=${id}`, 'owner', 403);
  if (storageRequests) assert.equal(storageRequests(), beforeDenials, 'Denials must not access body storage');
  assert.equal((await call(csv, 'owner', 200)).text.trimEnd(), marker + ' edited');
  assert.equal((await call('/export', 'other', 200)).text.trimEnd(), 'Other member sheet');
  return { read, edit, csv, upload, revision: revision(edited.text) };
}

const remote = process.env.SHEETS_PERMISSIONS_ORIGIN;
if (remote) {
  test('permission matrix on the isolated workers.dev site', async () => {
    assert.match(remote, /^https:\/\/ts-riaklo-sheets[a-z\d]+-web\.[a-z\d-]+\.workers\.dev$/);
    const fixtures = JSON.parse(await readFile(process.env.SHEETS_PERMISSIONS_FIXTURES, 'utf8'));
    await permissionMatrix(await matrixClient(remote, fetch, fixtures));
  });
} else {
  test('permission matrix on built Workers with D1 and synthetic services', async () => {
    const { convertV4MiniflareOptions, Miniflare, Response } = await import('miniflare');
    const origin = `https://ts-riaklo-${lane}-web.example.workers.dev`;
    const issuer = `https://ts-riaklo-${lane}-core.example.workers.dev`;
    const storageOrigin = 'https://storage.example.test';
    const dir = resolve(process.env.SHEETS_WEB_BUNDLE);
    const api = resolve('../workers/api/build');
    const key = randomBytes(32).toString('base64url');
    const errorPage = (await readdir(dir)).find(name => name.endsWith('-error.html'));
    const snapshots = new Map();
    const grants = {
      owner: { apps: ['sheets'], export_apps: ['sheets'] },
      other: { apps: ['sheets'], export_apps: ['sheets'] },
      unentitled: { apps: ['drive'], export_apps: ['drive'] }
    };
    let storageRequests = 0;
    let billingDown = false;
    const mf = new Miniflare(convertV4MiniflareOptions({
      workers: [
        {
          name: 'web',
          modulesRoot: dir,
          modules: [
            { type: 'ESModule', path: resolve(dir, 'worker.js') },
            { type: 'Text', path: resolve(dir, errorPage) }
          ],
          compatibilityDate: '2026-12-04',
          compatibilityFlags: ['enable_ctx_exports'],
          bindings: {
            SHEETS_TEST_ENABLED: 'true', SHEETS_ORIGIN: origin, CORE_ISSUER: issuer,
            CORE_CLIENT_ID: 'matrix', SHEETS_COOKIE_KEY: key
          },
          serviceBindings: {
            ASSETS: () => new Response(null, { status: 404 }),
            SHEETS: 'api',
            CORE_AUTH: request => {
              const url = new URL(request.url);
              assert.equal(url.origin, issuer);
              assert.equal(request.method, 'GET');
              const sub = request.headers.get('authorization')?.replace(/^Bearer /, '');
              if (!Object.hasOwn(grants, sub)) return new Response(null, { status: 401 });
              const grant = grants[sub];
              const account_id = `fixture-${sub}`;
              if (url.pathname === '/api/v1/account-session') {
                return Response.json({ sub, account_id, delete_after: grant.delete_after ?? null });
              }
              assert.equal(url.pathname, '/billing/v1/entitlements');
              if (billingDown) return new Response(null, { status: 503 });
              return Response.json({ apps: grant.apps, export_apps: grant.export_apps, account_id: grant.account_id ?? account_id });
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
          compatibilityDate: '2026-12-04',
          bindings: {
            SHEETS_TEST_ENABLED: 'true', CORE_ISSUER: issuer, TEST_LANE: lane,
            KOFRA_ENDPOINT: storageOrigin, KOFRA_REGION: 'test', KOFRA_BUCKET: 'fixture',
            KOFRA_ACCESS_KEY_ID: 'fixture-id', KOFRA_SECRET_ACCESS_KEY: 'fixture-key'
          },
          d1Databases: { SHEETS_DB: 'sheet-permission-matrix' },
          outboundService: async request => {
            const url = new URL(request.url);
            assert.equal(url.origin, storageOrigin);
            storageRequests++;
            if (request.method === 'PUT') {
              snapshots.set(url.pathname, await request.text());
              return new Response(null, { status: 200 });
            }
            assert.equal(request.method, 'GET');
            return snapshots.has(url.pathname)
              ? new Response(snapshots.get(url.pathname))
              : new Response(null, { status: 404 });
          }
        }
      ]
    }));

    try {
      const db = await mf.getD1Database('SHEETS_DB', 'api');
      async function migrate(name) {
        const sql = await readFile(new URL(`../../workers/api/migrations/${name}`, import.meta.url), 'utf8');
        await db.batch(sql.replace(/^--.*$/gm, '').split(';').filter(part => part.trim()).map(part => db.prepare(part)));
      }
      await migrate('0001_sheets.sql');
      const legacyId = randomUUID();
      const ownerKey = createHash('sha256').update(issuer).update('\0').update('owner').digest('hex');
      await db.prepare('INSERT INTO sheets (owner, revision) VALUES (?, ?)').bind(ownerKey, legacyId).run();
      snapshots.set(`/fixture/lanes/${lane}/sheets/${ownerKey}/${legacyId}`, grid('Legacy fixture'));
      await migrate('0002_sheet_ids.sql');

      const tokens = { owner: 'owner', other: 'other', unentitled: 'unentitled', revoked: 'revoked', mismatched: 'other' };
      const call = await matrixClient(origin, mf.dispatchFetch.bind(mf), { key, tokens });
      const { read, edit, csv, upload, revision } = await permissionMatrix(call, { legacyId, storageRequests: () => storageRequests });

      const beforeFailures = storageRequests;
      await call(read, 'mismatched', 503);
      billingDown = true;
      await call(csv, 'owner', 503);
      billingDown = false;
      grants.owner.account_id = 'unrelated-account';
      await call(edit, 'owner', 503, save('Mismatched account edit', revision));
      delete grants.owner.account_id;
      delete grants.owner.export_apps;
      await call(read, 'owner', 503);
      assert.equal(storageRequests, beforeFailures, 'Unavailable or invalid core grants must fail closed');

      grants.owner.export_apps = ['sheets'];
      grants.owner.apps = [];
      const expired = await call(read, 'owner', 403);
      assert.ok(expired.text.includes('Export your saved CSV'));
      const denied = await call(edit, 'owner', 403, save('Denied draft', revision));
      assert.ok(denied.text.includes('Denied draft'));
      assert.ok(!denied.text.includes(marker));
      await call(csv, 'owner', 403, draftCsv);
      assert.equal((await call(csv, 'owner', 200)).text.trimEnd(), marker + ' edited');

      grants.owner.apps = ['sheets'];
      grants.owner.export_apps = [];
      const readWithoutExport = await call(read, 'owner', 200);
      assert.ok(!readWithoutExport.text.includes('Export saved CSV'));
      await call(csv, 'owner', 403);
      await call(csv, 'owner', 403, draftCsv);

      grants.owner.export_apps = ['sheets'];
      grants.owner.delete_after = Math.floor(Date.now() / 1000) + 60;
      const closing = await call(read, 'owner', 200);
      assert.match(closing.text, /<textarea[^>]* readonly/);
      assert.ok(!closing.text.includes('Save changes'));
      await call(upload, 'owner', 403, 'Imported');
      await call(edit, 'owner', 403, save('Closing account edit', revision));
      assert.equal((await call(csv, 'owner', 200)).text.trimEnd(), marker + ' edited');
    } finally {
      await mf.dispose();
    }
  });
}
