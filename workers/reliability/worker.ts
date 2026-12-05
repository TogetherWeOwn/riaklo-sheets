import { breaches, monitoringStart, PROBE_INTERVAL, probes, readout } from './report.ts';

interface Env {
  UPTIME: AnalyticsEngineDataset;
  ANALYTICS_SQL: AnalyticsSQLBinding;
  APP_ORIGIN: string;
  REQUESTS_DATASET: string;
  UPTIME_DATASET: string;
  MONITORING_START: string;
  ALERT_URL: string;
  ALERT_KEY: string;
}

function httpsUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid monitoring URL');
  }
  return url;
}

export async function probe(origin: URL, check: typeof probes[number], fetchPage = fetch) {
  try {
    const response = await fetchPage(new URL(check.path, origin), {
      headers: { accept: 'text/html', 'cache-control': 'no-cache' },
      redirect: 'manual',
      signal: AbortSignal.timeout(8_000)
    });
    const requestId = response.headers.get('x-request-id');
    if (response.status !== 200 || !requestId ||
        !response.headers.get('content-type')?.startsWith('text/html')) {
      await response.body?.cancel();
      return false;
    }
    const html = await response.text();
    return html.includes(check.marker);
  } catch {
    return false;
  }
}

async function notify(env: Env, origin: URL, now: number, issues: string[], report?: Awaited<ReturnType<typeof readout>>) {
  // The receiver deduplicates scheduled retries within this UTC hour.
  const hour = Math.floor(now / 3_600_000);
  const event = { event: 'reliability_alert', host: origin.hostname, issues, report };
  let status: number | undefined;
  try {
    if (!env.ALERT_KEY) throw new Error('Missing alert key');
    const response = await fetch(httpsUrl(env.ALERT_URL), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.ALERT_KEY}`,
        'content-type': 'application/json',
        'user-agent': 'Service-Reliability/1.0',
        'idempotency-key': `${origin.hostname}:${hour}:${issues.join(',')}`
      },
      body: JSON.stringify(event),
      redirect: 'manual',
      signal: AbortSignal.timeout(8_000)
    });
    status = response.status;
    await response.body?.cancel();
    if (!response.ok) throw new Error('Alert not accepted');
  } catch {
    console.error({ ...event, delivery: 'failed', status });
    throw new Error('Reliability alert delivery failed');
  }
  console.warn({ ...event, delivery: 'accepted' });
}

export default {
  async scheduled(event, env) {
    if (event.cron !== '*/5 * * * *' && event.cron !== '2,17,32,47 * * * *') return;
    const origin = httpsUrl(env.APP_ORIGIN);
    if (origin.href !== origin.origin + '/') throw new Error('Probe target must be an HTTPS origin');
    const now = event.scheduledTime;
    if (now < monitoringStart(env.MONITORING_START)) return;
    if (event.cron === '*/5 * * * *') {
      const slot = Math.floor(now / PROBE_INTERVAL) * PROBE_INTERVAL / 1000;
      const results = await Promise.all(probes.map(async (check) => ({
        probe: check.label, ok: await probe(origin, check)
      })));
      const publicOk = results.every((result) => result.ok);
      // A single row and index per slot keep route coverage together under Analytics Engine sampling.
      env.UPTIME.writeDataPoint({
        indexes: [String(slot)], blobs: ['uptime_slot'],
        doubles: [slot, Number(publicOk), ...results.map(({ ok }) => Number(ok))]
      });
      console.log({ event: 'reliability_probe', slot, results });
      return;
    }
    let report;
    try {
      report = await readout(env, async (query, params) =>
        (await env.ANALYTICS_SQL.query({ query, params })).data, now, false);
    } catch {
      await notify(env, origin, now, ['reliability_query_failed']);
      throw new Error('Reliability query failed');
    }
    const issues = breaches(report);
    if (issues.length) await notify(env, origin, now, issues, report);
    console.log({ event: 'reliability_evaluation', report });
  }
} satisfies ExportedHandler<Env>;
