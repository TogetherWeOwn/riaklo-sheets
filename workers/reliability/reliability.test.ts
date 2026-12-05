import assert from 'node:assert/strict';
import { test } from 'node:test';
import { breaches, monitoringStart, PROBE_INTERVAL, probes, readout } from './report.ts';
import monitor, { probe } from './worker.ts';

const end = Date.parse('2026-12-05T00:00:00Z');
const now = end + PROBE_INTERVAL;
const config = {
  REQUESTS_DATASET: 'test-signals',
  UPTIME_DATASET: 'test-uptime',
  MONITORING_START: '2026-10-01T00:00:00Z'
};

test('uptime allows exactly 0.1% failed observations and the signed-in gate rejects exactly 0.5%', async () => {
  const report = await readout(config, async (query, params) => {
    if (query.includes('"test-signals"')) {
      assert.equal(params.start, '2026-11-28T00:00:00.000Z');
      assert.equal(params.end, '2026-12-05T00:00:00.000Z');
      assert.match(query, /index1 = 'signed_in'/);
      return [{ status: '200', requests: '198' }, { status: 404, requests: 1 }, { status: 599, requests: 1 }];
    }
    const monthly = params.start === '2026-11-05T00:00:00.000Z';
    return [{
      observed: 1_000, recentObserved: monthly ? 12 : 11,
      failed_public: 1, failed_home: 1, failed_support: 0
    }];
  }, now);
  const [publicPage] = report.uptime30d;
  assert.equal(publicPage.percent, 99.9);
  assert.equal(publicPage.breach, false);
  assert.equal(publicPage.missing, 7_640);
  assert.equal(publicPage.recentMissing, 0);
  assert.deepEqual(report.signedIn7d, {
    completeWindow: true, requests: 200, errors: 1, percent: 0.5, breach: true
  });
  assert.deepEqual(breaches(report), ['signed_in_5xx_breach']);
});

test('warmup and empty signed-in traffic leave the gates unproven', async () => {
  const report = await readout({
    ...config, MONITORING_START: '2026-12-04T23:55:00Z'
  }, async (query) => query.includes('"test-uptime"') ? [{
    observed: 1, recentObserved: 1, failed_public: 0, failed_home: 0, failed_support: 0
  }] : [], now);
  const [publicPage] = report.uptime30d;
  assert.equal(publicPage.expected, 1);
  assert.equal(publicPage.completeWindow, false);
  assert.equal(report.signedIn7d.completeWindow, false);
  assert.equal(report.signedIn7d.percent, null);
  assert.deepEqual(breaches(report), []);
});

test('the monitoring start is aligned and independent of the operator time zone', () => {
  assert.equal(monitoringStart('2026-12-05T00:00:00+00:00'), end);
  assert.throws(() => monitoringStart('2026-12-05T00:00:00'), /UTC five-minute boundary/);
  assert.throws(() => monitoringStart('2026-12-05T00:02:00Z'), /UTC five-minute boundary/);
  assert.throws(() => monitoringStart(undefined), /UTC five-minute boundary/);
});

test('the public probe checks the expected page without cookies or redirects', async () => {
  const page = probes[0];
  const origin = new URL('https://probe.example.test');
  const headers = { 'content-type': 'text/html; charset=utf-8', 'x-request-id': 'test-request-id' };
  const fetchPage = async (target: URL, init: RequestInit) => {
    assert.equal(target.href, 'https://probe.example.test/');
    assert.equal(init.redirect, 'manual');
    assert.equal(new Headers(init.headers).get('cookie'), null);
    return new Response(page.marker, { headers });
  };
  assert.equal(await probe(origin, page, fetchPage as typeof fetch), true);
  assert.equal(await probe(origin, page, async () => new Response(page.marker, { status: 503, headers })), false);
  assert.equal(await probe(origin, page, async () => new Response('Wrong page', { headers })), false);
  assert.equal(await probe(origin, page, async () => new Response(page.marker)), false);
});

test('the scheduled evaluator sends an identified HTTPS webhook for a signed-in breach', async (t) => {
  let destinationResponse = new Response(null, { status: 204 });
  const request = t.mock.method(globalThis, 'fetch', async (target: URL, init: RequestInit) => {
    assert.equal(target.href, 'https://alerts.example.test/receive');
    assert.equal(init.redirect, 'manual');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('user-agent'), 'Service-Reliability/1.0');
    assert.equal(headers.get('authorization'), 'Bearer fixture-key');
    const { issues } = JSON.parse(String(init.body));
    assert.deepEqual(issues, ['public_probe_gaps', 'signed_in_5xx_breach']);
    assert.ok(headers.get('idempotency-key'));
    return destinationResponse;
  });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const evaluate = () => monitor.scheduled({ cron: '2,17,32,47 * * * *', scheduledTime: now } as ScheduledController, {
    ...config,
    APP_ORIGIN: 'https://probe.example.test',
    ALERT_URL: 'https://alerts.example.test/receive',
    ALERT_KEY: 'fixture-key',
    UPTIME: { writeDataPoint() { assert.fail('an evaluation must not write probes'); } },
    ANALYTICS_SQL: {
      query: async <T extends Record<string, unknown> = Record<string, unknown>>({ query }: AnalyticsSQLQuery) => {
        const data = query.includes('"test-signals"') ? [{ status: 503, requests: 1 }] : [];
        return { data: data as unknown as T[], rows: data.length, statistics: { elapsed_ms: 0, rows_read: 0, bytes_read: 0 } };
      }
    }
  });
  await evaluate();
  assert.equal(request.mock.callCount(), 1);

  destinationResponse = Response.redirect('https://redirect.example.test/', 307);
  await assert.rejects(evaluate, /Reliability alert delivery failed/);
  assert.equal(request.mock.callCount(), 2);
});
