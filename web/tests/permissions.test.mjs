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
const saveInline = (text, revision) => new URLSearchParams({
  body: grid(text), revision, confirmation: 'inline'
});
const draftCsv = JSON.stringify([['Draft fixture']]);
const uuid = '[a-f0-9-]{36}';

const checkAuthCookie = (response, name, expiresImmediately = false) => {
  const cookie = response.headers.get('set-cookie') ?? '';
  assert.match(cookie, new RegExp(`^__Host-sheet-${name}=`));
  for (const flag of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax']) {
    assert.ok(cookie.split('; ').includes(flag), flag);
  }
  assert.doesNotMatch(cookie, /;\s*Domain=/i);
  if (expiresImmediately) assert.match(cookie, /; Max-Age=0(?:;|$)/i);
};

async function checkSignInEdge(mf, origin, issuer) {
  const homepage = await mf.dispatchFetch(origin);
  assert.equal(homepage.status, 200);
  assert.ok(homepage.headers.get('content-security-policy')?.split('; ').includes(`form-action 'self' ${issuer}`));
  await homepage.body.cancel();

  const auth = (step, method) => mf.dispatchFetch(origin + '/auth/' + step, {
    method,
    redirect: 'manual',
    headers: { origin, accept: 'text/html' }
  });
  for (const [step, method, cookie] of [
    ['start', 'POST', 'signin'],
    ['callback', 'GET', 'signin']
  ]) {
    const allowed = await auth(step, method);
    assert.equal(allowed.status, 303);
    checkAuthCookie(allowed, cookie, step === 'callback');
    if (step === 'callback') {
      assert.equal(allowed.headers.get('location'), '/?signin=failed');
      const retry = await mf.dispatchFetch(origin + '/?signin=failed');
      assert.equal(retry.status, 400);
      const html = await retry.text();
      assert.match(html, /Sign-in could not be completed/);
      assert.match(html, /Retry sign-in/);
      const requestId = retry.headers.get('x-request-id');
      assert.ok(requestId && html.includes(requestId));
    }
    if (step === 'start') {
      const authorization = new URL(allowed.headers.get('location'));
      assert.equal(authorization.origin, issuer);
      assert.equal(authorization.pathname, '/authorize');
      assert.equal(authorization.searchParams.get('redirect_uri'), origin + '/auth/callback');
    }
    const blocked = await auth(step, method);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get('retry-after'), '60');
    assert.equal(blocked.headers.get('set-cookie'), null);
    const id = blocked.headers.get('x-request-id');
    assert.ok(id && (await blocked.text()).includes(id));
  }

  const signOut = await auth('signout', 'POST');
  assert.equal(signOut.status, 303);
  checkAuthCookie(signOut, 'session', true);
}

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
        ...(body instanceof URLSearchParams && body.has('confirmation')
          ? { accept: 'application/json', 'x-sveltekit-action': 'true' }
          : { accept: 'text/html' }),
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
  test('permission matrix on built Workers with D1 and synthetic services', { timeout: 30_000 }, async () => {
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
    const closures = [];
    let failDeletes = false;
    let failAck = false;
    let historyFailure;
    let beforePut;
    const options = {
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
          ratelimits: { SIGNIN_RATE_LIMIT: { namespace_id: '1', simple: { limit: 1, period: 60 } } },
          bindings: {
            DATA_LIFECYCLE_ENABLED: 'true', SHEETS_TEST_ENABLED: 'true', SHEETS_ORIGIN: origin, CORE_ISSUER: issuer,
            CORE_CLIENT_ID: 'matrix', SHEETS_COOKIE_KEY: key
          },
          serviceBindings: {
            ASSETS: () => new Response(null, { status: 404 }),
            SHEETS: 'api-fixture',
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
          name: 'api-fixture',
          modules: true,
          script: `export default {
            async fetch(request, env) {
              if (new URL(request.url).pathname === '/versions') {
                const fixture = await env.HISTORY_FAILURE.fetch('https://fixture.invalid/');
                if (fixture.status === 503) throw new Error('Synthetic service failure');
                if (fixture.status === 200) return fixture;
              }
              return env.API.fetch(request);
            }
          };`,
          serviceBindings: {
            API: 'api',
            HISTORY_FAILURE: () => {
              if (historyFailure === 'binding') return new Response(null, { status: 503 });
              if (historyFailure === 'json') return new Response('unreadable fixture');
              return new Response(null, { status: 204 });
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
            DATA_LIFECYCLE_ENABLED: 'true', REVISION_COMPACTION_ENABLED: 'true', ACCOUNT_CLOSURE_CONSUMER_KEY: 'fixture-consumer',
            SHEETS_TEST_ENABLED: 'true', CORE_ISSUER: issuer, TEST_LANE: lane,
            KOFRA_ENDPOINT: storageOrigin, KOFRA_REGION: 'test', KOFRA_BUCKET: 'fixture',
            KOFRA_ACCESS_KEY_ID: 'fixture-id', KOFRA_SECRET_ACCESS_KEY: 'fixture-key'
          },
          d1Databases: { SHEETS_DB: 'sheet-permission-matrix' },
          serviceBindings: {
            CORE_CLOSURES: async request => {
              assert.equal(request.headers.get('authorization'), 'Bearer fixture-consumer');
              const path = new URL(request.url).pathname;
              if (request.method === 'GET') {
                assert.equal(path, '/api/account-closures');
                return Response.json({ closures });
              }
              assert.equal(path, '/api/account-closures/ack');
              if (failAck) return new Response(null, { status: 503 });
              const id = new URLSearchParams(await request.text()).get('id');
              assert.equal(closures[0]?.id, id);
              closures.shift();
              return new Response(null, { status: 204 });
            }
          },
          outboundService: async request => {
            const url = new URL(request.url);
            assert.equal(url.origin, storageOrigin);
            storageRequests++;
            if (request.method === 'PUT') {
              await beforePut?.();
              snapshots.set(url.pathname, await request.text());
              return new Response(null, { status: 200 });
            }
            if (request.method === 'DELETE') {
              if (failDeletes) return new Response(null, { status: 503 });
              snapshots.delete(url.pathname);
              return new Response(null, { status: 204 });
            }
            if (url.searchParams.get('list-type') === '2') {
              const prefix = '/fixture/' + url.searchParams.get('prefix');
              const limit = Number(url.searchParams.get('max-keys'));
              const after = url.searchParams.get('continuation-token') ?? '';
              const keys = [...snapshots.keys()].filter(key => key.startsWith(prefix) && key > after).sort();
              const values = keys.slice(0, limit);
              const truncated = values.length < keys.length;
              const next = truncated ? `<NextContinuationToken>${values.at(-1)}</NextContinuationToken>` : '';
              const contents = values.map(value => `<Contents><Key>${value.slice('/fixture/'.length)}</Key><LastModified>2020-01-01T00:00:00Z</LastModified><ETag>fixture</ETag><Size>1</Size></Contents>`).join('');
              return new Response(`<ListBucketResult><IsTruncated>${truncated}</IsTruncated>${next}${contents}</ListBucketResult>`);
            }
            assert.equal(request.method, 'GET');
            return snapshots.has(url.pathname)
              ? new Response(snapshots.get(url.pathname))
              : new Response(null, { status: 404 });
          }
        }
      ]
    };
    const apiConfig = options.workers.find(worker => worker.name === 'api');
    options.workers.push({
      ...apiConfig,
      name: 'api-bytes',
      bindings: { ...apiConfig.bindings, REVISION_BYTES_ENABLED: 'true' }
    });
    const mf = new Miniflare(convertV4MiniflareOptions(options));

    try {
      const db = await mf.getD1Database('SHEETS_DB', 'api');
      async function migrate(name) {
        const sql = await readFile(new URL(`../../workers/api/migrations/${name}`, import.meta.url), 'utf8');
        const statements = sql.replace(/^--.*$/gm, '').split(/;(?=\s*(?:CREATE|INSERT|UPDATE|DROP|ALTER|$))/i);
        await db.batch(statements.filter(part => part.trim()).map(part => db.prepare(part)));
      }
      await migrate('0001_sheets.sql');
      const legacyId = randomUUID();
      const ownerKey = createHash('sha256').update(issuer).update('\0').update('owner').digest('hex');
      await db.prepare('INSERT INTO sheets (owner, revision) VALUES (?, ?)').bind(ownerKey, legacyId).run();
      snapshots.set(`/fixture/lanes/${lane}/sheets/${ownerKey}/${legacyId}`, grid('Legacy fixture'));
      await migrate('0002_sheet_ids.sql');
      await migrate('0003_data_lifecycle.sql');
      await migrate('0004_admissions.sql');
      await migrate('0005_revision_compaction.sql');
      await migrate('0006_revision_bodies.sql');
      const apiWorker = await mf.getWorker('api');
      const admission = async (subject, method = 'GET') => {
        const response = await apiWorker.fetch('https://sheets.internal/admission', {
          method, headers: { 'x-sheet-subject': subject, 'x-request-id': randomUUID() }
        });
        await response.body?.cancel();
        return response.status;
      };
      const recordedAdmission = () =>
        db.prepare('SELECT owner FROM admissions WHERE owner = ?').bind(ownerKey).first('owner');
      assert.equal(await recordedAdmission(), ownerKey, 'Migration admits saved owners');
      await db.prepare('DELETE FROM admissions WHERE owner = ?').bind(ownerKey).run();
      assert.equal(await admission('owner'), 204, 'Pause admits saved owners from older sessions');
      assert.equal(await admission('other'), 403);
      assert.equal(await admission('owner', 'POST'), 204);
      assert.equal(await admission('owner', 'POST'), 204, 'Enrollment can be retried');
      assert.equal(await recordedAdmission(), ownerKey);
      await db.prepare("INSERT INTO erasures (owner, token, ready_at, closing) VALUES (?, 'fixture', 0, 1)").bind(ownerKey).run();
      assert.equal(await admission('owner', 'POST'), 409, 'Closure refuses enrollment');
      await db.prepare('DELETE FROM erasures WHERE owner = ?').bind(ownerKey).run();


      const tokens = { owner: 'owner', other: 'other', unentitled: 'unentitled', revoked: 'revoked', mismatched: 'other' };
      await checkSignInEdge(mf, origin, issuer);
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
      delete grants.owner.delete_after;
      const member = 'owner';
      const foreign = 'other';
      const target = legacyId;
      const formula = '=SUM(1,2)';
      const beforeSave = storageRequests;
      const confirmation = await call(edit, member, 200, saveInline(formula, revision));
      assert.equal(JSON.parse(confirmation.text).type, 'success');
      assert.equal(storageRequests, beforeSave + 1, 'Confirmation uses only the snapshot PUT');
      const json = `/export?format=json&sheet=${target}`;
      grants.owner.delete_after = Math.floor(Date.now() / 1000) + 60;
      const exported = await call(json, member, 200);
      assert.equal(exported.response.headers.get('content-disposition'), 'attachment; filename="sheet.json"');
      assert.equal(JSON.parse(exported.text).cells.A1, formula);
      assert.equal((await call(csv, member, 200)).text.trimEnd(), '3');
      delete grants.owner.delete_after;
      await call(json, foreign, 403);
      await call(json, null, 401);
      const currentRevision = (await db.prepare('SELECT revision FROM sheets WHERE owner = ?').bind(ownerKey).first()).revision;

      const prefix = `/fixture/lanes/${lane}/sheets/${ownerKey}/`;
      const controlOwner = createHash('sha256').update(issuer).update('\0').update('other').digest('hex');
      const controlRevision = await db.prepare('SELECT revision FROM sheets WHERE owner = ?').bind(controlOwner).first('revision');
      const controlKey = `/fixture/lanes/${lane}/sheets/${controlOwner}/${controlRevision}`;
      const controlBody = snapshots.get(controlKey);
      assert.ok(controlBody, 'The control member has a saved object');
      const countObjects = () => [...snapshots.keys()].filter(key => key.startsWith(prefix)).length;
      const verifyEmpty = async () => {
        assert.equal(countObjects(), 0);
        assert.equal(snapshots.get(controlKey), controlBody, 'Keep the control member’s saved object');
        for (const table of ['sheets', 'retained_versions', 'erasures']) {
          assert.equal(await db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE owner = ?`).bind(ownerKey).first('count'), 0);
        }
      };
      const tick = () => apiWorker.scheduled({ cron: '*/5 * * * *' });
      const tracked = await db.prepare('SELECT revision FROM retained_versions WHERE owner = ?').bind(ownerKey).first('revision');
      assert.ok(tracked);
      snapshots.set(`/fixture/lanes/${lane}/sheets/!malformed`, 'Malformed fixture key');
      const orphan = prefix + randomUUID();
      snapshots.set(orphan, 'Legacy unpublished fixture');
      await db.prepare('UPDATE retained_versions SET expires = 1 WHERE owner = ? AND revision = ?').bind(ownerKey, tracked).run();
      await tick();
      assert.ok(snapshots.has(prefix + tracked), 'Compaction keeps confirmed history past legacy expiry');
      assert.ok(!snapshots.has(orphan), 'Legacy orphan is gone');
      assert.ok(snapshots.has(prefix + currentRevision), 'Keep the current revision regardless of age');

      const beforeFailure = countObjects();
      await db.prepare("CREATE TRIGGER fixture_abort BEFORE UPDATE ON sheets BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END").run();
      const failedSave = await call(edit, member, 503, save('Failed publish', currentRevision));
      assert.match(failedSave.text, /Failed publish/);
      assert.match(failedSave.text, /Retry save/);
      await db.prepare('DROP TRIGGER fixture_abort').run();
      assert.equal(countObjects(), beforeFailure + 1, 'The failed save left an object after PUT');
      const remove = `/?/delete&sheet=${target}`;
      const confirm = new URLSearchParams({ revision: currentRevision, confirm: 'yes' });
      await call(remove, foreign, 403, confirm);
      assert.equal(countObjects(), beforeFailure + 1, 'Cross-member deletion cannot touch the prefix');
      // Exceed the first LIST page and interrupt deletion before the first DELETE.
      for (let i = 0; i < 21; i++) snapshots.set(prefix + randomUUID(), 'Unpublished fixture');
      failDeletes = true;
      await call(remove, member, 503, confirm);
      failDeletes = false;
      await tick();
      await tick();
      await verifyEmpty();
      assert.equal(await db.prepare('SELECT COUNT(*) AS count FROM sheets').first('count'), 1);

      await call('/?/save', member, 303, save('Delete synchronously'));
      const recreated = await db.prepare('SELECT id, revision FROM sheets WHERE owner = ?').bind(ownerKey).first();
      const beforeDelete = storageRequests;
      const deleted = await call(`/?/delete&sheet=${recreated.id}`, member, 303, new URLSearchParams({ revision: recreated.revision, confirm: 'yes' }));
      assert.equal(deleted.response.headers.get('location'), '/?deletion=complete');
      assert.equal(storageRequests - beforeDelete, 2, 'Tracked data needs one DELETE and one empty-prefix LIST');
      assert.equal(await admission('owner'), 204, 'Item deletion keeps enrollment');
      await verifyEmpty();

      const savedHead = () => db.prepare('SELECT id, revision FROM sheets WHERE owner = ?').bind(ownerKey).first();
      const revisions = [];
      const bodies = Array.from({ length: 16 }, (_, i) => `Version ${i}`);
      bodies[2] = '=SUM(1,2)';
      for (let i = 0; i < bodies.length; i++) {
        await call('/?/save', member, 303, save(bodies[i], revisions.at(-1) ?? ''));
        revisions.push((await savedHead()).revision);
      }
      const versionsHead = await savedHead();
      const beforeStaleSave = storageRequests;
      const staleSave = await apiWorker.fetch('https://sheets.internal/sheet', {
        method: 'PUT',
        headers: {
          'x-sheet-subject': 'owner',
          'x-write-checked-at': String(Math.floor(Date.now() / 1000)),
          'if-match': revisions[0]
        },
        body: grid('Stale draft')
      });
      assert.equal(staleSave.status, 409, 'The reservation rejects a stale save without an explicit item ID');
      await staleSave.body?.cancel();
      assert.equal(storageRequests, beforeStaleSave, 'A stale reservation never reaches object storage');
      assert.deepEqual(await savedHead(), versionsHead);
      const saveVia = (worker, ifMatch, text) => worker.fetch('https://sheets.internal/sheet', {
        method: 'PUT',
        headers: {
          'x-sheet-subject': 'owner',
          'x-write-checked-at': String(Math.floor(Date.now() / 1000)),
          'if-match': ifMatch
        },
        body: grid(text)
      });
      // A head exists, so an empty If-Match is a stale first save.
      const emptyMatch = await saveVia(apiWorker, '', 'Blind overwrite');
      assert.equal(emptyMatch.status, 409, 'An empty If-Match cannot overwrite an existing head');
      await emptyMatch.body?.cancel();
      assert.equal(storageRequests, beforeStaleSave, 'An empty If-Match never reaches object storage');
      // With REVISION_BYTES_ENABLED the save keeps its head read; stale and empty still stop before storage.
      const bytesApi = await mf.getWorker('api-bytes');
      for (const ifMatch of [revisions[0], '']) {
        const staleBytes = await saveVia(bytesApi, ifMatch, 'Stale draft');
        assert.equal(staleBytes.status, 409, 'The flag-on save rejects a stale revision');
        await staleBytes.body?.cancel();
      }
      assert.equal(storageRequests, beforeStaleSave, 'Flag-on stale saves never reach object storage');
      assert.deepEqual(await savedHead(), versionsHead);
      const now = Math.floor(Date.now() / 1000);
      const hour = now - now % 3600;
      const day = now - now % 86400;
      const timestamps = [day - 31 * 86400, day - 4 * 86400, day - 4 * 86400 + 1,
        hour - 3 * 3600, hour - 3 * 3600 + 1, hour - 2 * 3600, hour - 2 * 3600 + 1];
      await db.batch(timestamps.map((time, i) => db.prepare('UPDATE retained_versions SET saved_at = ? WHERE owner = ? AND revision = ?')
        .bind(time, ownerKey, revisions[i])));
      // Include the owner even when the previous scan stopped at the end of its page.
      await db.prepare('DELETE FROM revision_compaction_cursor').run();
      const putStarted = Promise.withResolvers();
      const finishConcurrentPut = Promise.withResolvers();
      beforePut = async () => {
        putStarted.resolve();
        await finishConcurrentPut.promise;
      };
      const concurrentSave = call(`/?/save&sheet=${versionsHead.id}`, member, 303, save('Concurrent save', versionsHead.revision));
      await Promise.race([putStarted.promise, concurrentSave.then(() => assert.fail('Save never reached Kofra PUT'))]);
      try {
        const markStarted = Math.floor(Date.now() / 1000);
        await tick();
        const marked = await db.prepare('SELECT revision, compact_after FROM retained_versions WHERE owner = ? AND compact_after IS NOT NULL')
          .bind(ownerKey).all();
        assert.deepEqual(new Set(marked.results.map(row => row.revision)),
          new Set([0, 1, 3, 5, 7].map(i => revisions[i])));
        assert.ok(marked.results.every(row => row.compact_after > markStarted + 125),
          'Deletion starts after the restore authorization window, including clock skew');
        assert.equal(countObjects(), 16, 'Read grace keeps objects before the due time');
        await db.prepare('UPDATE retained_versions SET compact_after = 1 WHERE owner = ? AND compact_after IS NOT NULL').bind(ownerKey).run();
        failDeletes = true;
        try {
          await tick();
          assert.equal(countObjects(), 16, 'Failed deletions leave objects for retry');
        } finally {
          failDeletes = false;
        }
        snapshots.delete(prefix + revisions[0]); // Simulate an interrupted deletion after Kofra succeeded.
        await tick();
        assert.deepEqual(new Set([...snapshots.keys()].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length))),
          new Set([2, 4, 6, 8, 9, 10, 11, 12, 13, 14, 15].map(i => revisions[i])));
        assert.equal((await savedHead()).revision, versionsHead.revision);
      } finally {
        beforePut = undefined;
        finishConcurrentPut.resolve();
        await concurrentSave;
      }
      const afterConcurrent = await savedHead();
      assert.notEqual(afterConcurrent.revision, versionsHead.revision);
      const reloaded = await call('/?sheet=' + versionsHead.id, member, 200);
      assert.ok(reloaded.text.includes('Concurrent save'));
      assert.ok(reloaded.text.includes('href="/versions?sheet=' + versionsHead.id + '"'));
      const history = (await call('/versions?sheet=' + versionsHead.id, member, 200)).text;
      assert.ok(history.includes(revisions[2]) && !history.includes(revisions[0]));
      await call('/versions?sheet=' + versionsHead.id, foreign, 403);
      const restorePath = `/versions?/restore&sheet=${versionsHead.id}`;
      const restoreForm = (source, expected) => (new URLSearchParams({ revision: expected, restore: source }));
      for (const failure of ['binding', 'json']) {
        historyFailure = failure;
        const historyError = await call('/versions?sheet=' + versionsHead.id, member, 503);
        assert.ok(historyError.text.includes('Could not open version history. Try again.'));
        const restoreError = await call(restorePath, member, 503, restoreForm(revisions[2], afterConcurrent.revision));
        assert.ok(restoreError.text.includes('Could not confirm the restore. Reopen the editor before retrying.'));
        assert.equal((await savedHead()).revision, afterConcurrent.revision);
      }
      historyFailure = undefined;
      await call(restorePath, member, 409, restoreForm(revisions[2], versionsHead.revision));
      await call(restorePath, member, 404, restoreForm(revisions[0], afterConcurrent.revision));
      await db.prepare("CREATE TRIGGER fixture_abort BEFORE UPDATE ON sheets BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END").run();
      try {
        await call(restorePath, member, 503, restoreForm(revisions[2], afterConcurrent.revision));
        assert.ok((await call('/?sheet=' + versionsHead.id, member, 200)).text.includes('Concurrent save'));
        assert.equal((await savedHead()).revision, afterConcurrent.revision);
      } finally {
        await db.prepare('DROP TRIGGER fixture_abort').run();
      }
      await call(restorePath, member, 303, restoreForm(revisions[2], afterConcurrent.revision));
      const restored = await savedHead();
      assert.equal(restored.id, afterConcurrent.id);
      assert.ok(!revisions.includes(restored.revision) && restored.revision !== afterConcurrent.revision);
      assert.ok((await call('/?sheet=' + restored.id, member, 200)).text.includes(bodies[2]));
      assert.equal(JSON.parse((await call('/export?format=json&sheet=' + restored.id, member, 200)).text).cells.A1, bodies[2]);
      assert.equal((await call('/export?sheet=' + restored.id, member, 200)).text.trimEnd(), '3');
      await call(`/?/delete&sheet=${restored.id}`, member, 303, new URLSearchParams({ revision: restored.revision, confirm: 'yes' }));
      await verifyEmpty();


      await call('/?/save', member, 303, save('Delete with in-flight save'));
      const active = await db.prepare('SELECT id, revision FROM sheets WHERE owner = ?').bind(ownerKey).first();
      const started = Promise.withResolvers();
      const finishPut = Promise.withResolvers();
      beforePut = async () => {
        started.resolve();
        await finishPut.promise;
      };
      const saving = call(`/?/save&sheet=${active.id}`, member, 403, save('In-flight save', active.revision));
      await Promise.race([started.promise, saving.then(() => assert.fail('Save never reached Kofra PUT'))]);
      try {
        const requested = await call(`/?/delete&sheet=${active.id}`, member, 303, new URLSearchParams({ revision: active.revision, confirm: 'yes' }));
        assert.equal(requested.response.headers.get('location'), '/?deletion=requested');
        assert.equal(countObjects(), 1, 'Delete must wait for the pending PUT');
      } finally {
        beforePut = undefined;
        finishPut.resolve();
        await saving;
      }
      await tick();
      await verifyEmpty();

      await call('/?/save', member, 303, save('New closure data'));
      snapshots.set(prefix + randomUUID(), 'Interrupted before the metadata update');
      delete grants.owner;
      const closure = { id: 'a'.repeat(43), sub: 'owner', closed_at: Math.floor(Date.now() / 1000) };
      closures.push(closure);
      await tick();
      assert.equal(closures.length, 1, 'Keep the delivery during the write grace period');
      assert.ok(countObjects() > 0, 'Keep stored objects during the write grace period');
      closure.closed_at -= 300;
      failAck = true;
      await tick();
      await verifyEmpty();
      assert.equal(await recordedAdmission(), null, 'Account closure erases enrollment');
      assert.equal(await admission('owner'), 403);
      assert.equal(closures.length, 1, 'Failed ACK leaves the delivery available');
      failAck = false;
      await tick();
      await verifyEmpty();
      assert.equal(closures.length, 0, 'Delivery is acknowledged only after deletion');
      await call(json, member, 401);
    } finally {
      await mf.dispose();
    }
  });
}
