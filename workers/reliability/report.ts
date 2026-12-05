export const PROBE_INTERVAL = 5 * 60_000;
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

export const probes = [
  { label: 'home', path: '/', marker: '<h1>Your sheet</h1>' },
  { label: 'support', path: '/support', marker: '<h1>Help and FAQs</h1>' }
] as const;

export const uptimeLabels = ['public', ...probes.map(({ label }) => label)] as const;

type Query = (query: string, params: Record<string, string | number>) => Promise<Record<string, unknown>[]>;

interface Config {
  REQUESTS_DATASET: string;
  UPTIME_DATASET: string;
  MONITORING_START: string;
}

function table(name: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error('Invalid Analytics Engine dataset');
  return `events.analyticsEngine."${name}"`;
}

function count(value: unknown) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) {
    throw new Error('Invalid Analytics Engine count');
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new Error('Invalid Analytics Engine count');
  return number;
}

export function monitoringStart(value: string | undefined) {
  const start = value && /(?:Z|\+00:00)$/.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(start) || start % PROBE_INTERVAL !== 0) {
    throw new Error('Monitoring start must be a timezone-qualified UTC five-minute boundary');
  }
  return start;
}

export async function readout(config: Config, query: Query, now: number, includeWeek = true) {
  const started = monitoringStart(config.MONITORING_START);
  // Leave time for the scheduled invocation and Analytics Engine ingestion.
  const until = Math.floor((now - PROBE_INTERVAL) / PROBE_INTERVAL) * PROBE_INTERVAL;
  const end = new Date(until).toISOString();

  async function uptime(days: number) {
    const windowStart = until - days * DAY;
    const from = Math.min(until, Math.max(windowStart, started));
    const recent = Math.max(from, until - HOUR);
    const expected = (until - from) / PROBE_INTERVAL;
    const recentExpected = (until - recent) / PROBE_INTERVAL;
    const failureCounts = uptimeLabels.map((label, index) =>
      `COUNT(DISTINCT CASE WHEN double${index + 2} = 0 THEN double1 END) AS failed_${label}`);
    const [row] = expected ? await query(`
      SELECT COUNT(DISTINCT double1) AS observed,
        COUNT(DISTINCT CASE WHEN double1 >= $recentSlot THEN double1 END) AS recentObserved,
        ${failureCounts.join(',\n        ')}
      FROM ${table(config.UPTIME_DATASET)}
      WHERE timestamp >= $start AND blob1 = 'uptime_slot'
        AND double1 >= $firstSlot AND double1 < $endSlot
    `, {
      start: new Date(from).toISOString(),
      firstSlot: from / 1000, endSlot: until / 1000, recentSlot: recent / 1000
    }) : [];
    const observed = row ? count(row.observed) : 0;
    const recentObserved = row ? count(row.recentObserved) : 0;
    if (observed > expected || recentObserved > Math.min(observed, recentExpected)) {
      throw new Error('Inconsistent probe counts');
    }
    const missing = expected - observed;
    const recentMissing = recentExpected - recentObserved;
    const completeWindow = started <= windowStart;
    return uptimeLabels.map((label) => {
      const failed = row ? count(row[`failed_${label}`]) : 0;
      if (failed > observed) throw new Error('Inconsistent probe counts');
      const percent = observed ? 100 * (observed - failed) / observed : null;
      const breach = observed > 0 && failed * 1000 > observed;
      return { probe: label, completeWindow, expected, observed, failed, missing, recentMissing, percent, breach };
    });
  }

  async function signedIn() {
    const windowStart = until - 7 * DAY;
    const from = Math.min(until, Math.max(windowStart, started));
    // The unified SQL API applies Analytics Engine sample weights to COUNT(*).
    const rows = from === until ? [] : await query(`
      SELECT double1 AS status, COUNT(*) AS requests
      FROM ${table(config.REQUESTS_DATASET)}
      WHERE timestamp >= $start AND timestamp < $end
        AND index1 = 'signed_in'
      GROUP BY double1
    `, { start: new Date(from).toISOString(), end });
    let requests = 0;
    let errors = 0;
    for (const row of rows) {
      const status = count(row.status);
      const total = count(row.requests);
      requests += total;
      if (status >= 500 && status < 600) errors += total;
    }
    return {
      completeWindow: started <= windowStart,
      requests, errors, percent: requests ? 100 * errors / requests : null,
      breach: requests > 0 && errors * 200 >= requests
    };
  }

  const [uptime30d, uptime7d, signedIn7d] = await Promise.all([
    uptime(30), includeWeek ? uptime(7) : undefined, signedIn()
  ]);
  return { started: new Date(started).toISOString(), end, uptime30d, uptime7d, signedIn7d };
}

export function breaches(report: Awaited<ReturnType<typeof readout>>) {
  const issues: string[] = [];
  for (const { probe, breach, recentMissing } of report.uptime30d) {
    if (probe !== 'public') continue;
    if (breach) issues.push(`${probe}_uptime_breach`);
    if (recentMissing) issues.push(`${probe}_probe_gaps`);
  }
  if (report.signedIn7d.breach) issues.push('signed_in_5xx_breach');
  return issues;
}
