import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { EncryptJWT } from 'jose';
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare';
import { checkBudgets, measureReads } from './read-latency.mjs';

const origin = 'https://ts-app-sheetslatency-web.example.workers.dev';
const issuer = 'https://ts-app-sheetslatency-core.example.workers.dev';
const storageOrigin = 'https://storage.example.test';
const cookieName = '__Host-sheet-session';
const lane = 'sheetslatency';
const dir = resolve(process.env.SHEETS_WEB_BUNDLE);
const workers = fileURLToPath(new URL('../../workers/api/', import.meta.url));
const api = resolve(workers, 'build');
const sheetCount = 1000;
const versionCount = 1000;
const historyPage = 100;

test('1,000-sheet history and open latency budget on built Workers', { timeout: 120_000 }, async () => {
  const key = randomBytes(32);
  const marker = `Latency fixture ${randomUUID()}`;
  const columns = ['A', 'B', 'C', 'D'];
  const cells = { A1: marker };
  for (let row = 2; row <= 500; row += 1) {
    for (const column of columns) cells[`${column}${row}`] = column === 'D' ? `=B${row}*C${row}` : `${row * 7}`;
  }
  const body = JSON.stringify({ rows: 500, columns: columns.length, cells });
  const objects = new Map();
  const storage = { get: 0, other: 0 };
  const errorPage = (await readdir(dir)).find(name => name.endsWith('-error.html'));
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
        ratelimits: { SIGNIN_RATE_LIMIT: { namespace_id: '1', simple: { limit: 1, period: 60 } } },
        bindings: {
          SHEETS_TEST_ENABLED: 'true', SHEETS_ORIGIN: origin, CORE_ISSUER: issuer, GIT_SHA: 'a'.repeat(40),
          CORE_CLIENT_ID: 'latency', SHEETS_COOKIE_KEY: key.toString('base64url'), CF_WEB_ANALYTICS_TOKEN: '0'.repeat(32)
        },
        serviceBindings: {
          ASSETS: () => new Response(null, { status: 404 }),
          SHEETS: 'api',
          CORE_AUTH: request => {
            const url = new URL(request.url);
            const subject = request.headers.get('authorization')?.replace(/^Bearer /, '');
            if (url.pathname === '/api/v1/account-session') {
              return Response.json({ sub: subject, account_id: `fixture-${subject}`, delete_after: null });
            }
            assert.equal(url.pathname, '/billing/v1/entitlements');
            return Response.json({ apps: ['sheets'], export_apps: ['sheets'], account_id: `fixture-${subject}` });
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
          REVISION_COMPACTION_ENABLED: 'true', SHEETS_TEST_ENABLED: 'true', CORE_ISSUER: issuer, TEST_LANE: lane,
          GIT_SHA: 'a'.repeat(40), KOFRA_ENDPOINT: storageOrigin, KOFRA_REGION: 'test', KOFRA_BUCKET: 'fixture',
          KOFRA_ACCESS_KEY_ID: 'fixture-id', KOFRA_SECRET_ACCESS_KEY: 'fixture-secret'
        },
        d1Databases: { SHEETS_DB: 'sheets-read-latency' },
        outboundService: request => {
          const url = new URL(request.url);
          assert.equal(url.origin, storageOrigin);
          if (request.method !== 'GET') {
            storage.other += 1;
            return new Response(null, { status: 405 });
          }
          storage.get += 1;
          return objects.has(url.pathname)
            ? new Response(objects.get(url.pathname))
            : new Response(null, { status: 404 });
        }
      }
    ]
  }));

  try {
    const db = await mf.getD1Database('SHEETS_DB', 'api');
    const migrations = resolve(workers, 'migrations');
    for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile(resolve(migrations, name), 'utf8');
      const statements = sql.replace(/^--.*$/gm, '').split(/;(?=\s*(?:CREATE|INSERT|UPDATE|DROP|ALTER|$))/i);
      await db.batch(statements.filter(part => part.trim()).map(part => db.prepare(part)));
    }

    const subject = 'latency-member';
    const owner = createHash('sha256').update(issuer).update('\0').update(subject).digest('hex');
    const sheet = randomUUID();
    const revision = randomUUID();
    await db.batch([
      // Other members' sheets and the measured member's retained history.
      db.prepare(`INSERT INTO sheets (id, owner, revision)
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
        SELECT printf('%08x-0000-4000-8000-%012x', i, i), lower(hex(randomblob(32))), printf('%08x-0000-4000-9000-%012x', i, i) FROM n`)
        .bind(sheetCount - 1),
      db.prepare('INSERT INTO sheets (id, owner, revision) VALUES (?1, ?2, ?3)').bind(sheet, owner, revision),
      db.prepare(`INSERT INTO retained_versions (owner, revision, expires, writing, saved_at)
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
        SELECT ?1, printf('%08x-0000-4000-a000-%012x', i, i), unixepoch() + 86400, 0, unixepoch() - ?2 * 60 + i * 60 FROM n`)
        .bind(owner, versionCount)
    ]);
    objects.set(`/fixture/lanes/${lane}/sheets/${owner}/${revision}`, body);

    // The first history page must stop at the page size instead of reading the member's whole history.
    const source = await readFile(resolve(workers, 'src/sheets/versions.rs'), 'utf8');
    const historySql = source.match(/const HISTORY: &str = "([^"]+)";/)?.[1];
    assert.ok(historySql, 'versions.rs must define the HISTORY query');
    const page = await db.prepare(historySql).bind(owner, sheet).all();
    assert.equal(page.results.length, historyPage);
    assert.ok(page.meta.rows_read <= historyPage + 5,
      `History first page read ${page.meta.rows_read} rows for ${versionCount} versions`);

    async function session() {
      const value = await new EncryptJWT({ subject, token: subject })
        .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
        .setAudience(cookieName)
        .setExpirationTime('5m')
        .encrypt(key);
      return `${cookieName}=${value}`;
    }
    const send = (path, cookie) => mf.dispatchFetch(origin + path, {
      redirect: 'manual', headers: { accept: 'text/html', cookie }
    });

    const sampleCount = 40;
    const report = await measureReads(send, session, { sheet, marker, sampleCount });
    // Opening reads one body; history never reads storage.
    assert.deepEqual(storage, { get: sampleCount * 2, other: 0 });
    console.log(JSON.stringify({ sheetCount, versionCount, historyRowsRead: page.meta.rows_read, ...report }, null, 2));
    checkBudgets(report);
  } finally {
    await mf.dispose();
  }
});
