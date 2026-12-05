import { breaches, readout } from './report.ts';

const { CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN } = process.env;
const [requests, uptime, start] = process.argv.slice(2);
if (!requests || !uptime || !start || !CLOUDFLARE_ACCOUNT_ID || !CLOUDFLARE_API_TOKEN) {
  console.error('Use the Analytics Read credential and pass REQUESTS_DATASET UPTIME_DATASET MONITORING_START.');
  process.exit(2);
}
try {
  const report = await readout({
    REQUESTS_DATASET: requests,
    UPTIME_DATASET: uptime,
    MONITORING_START: start
  }, async (query, params) => {
    const response = await fetch('https://api.cloudflare.com/client/v4/analytics/sql', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${CLOUDFLARE_API_TOKEN}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ query, params, scope: { accountTag: CLOUDFLARE_ACCOUNT_ID } }),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000)
    });
    if (!response.ok) throw new Error(`Cloudflare SQL API returned HTTP ${response.status}`);
    const { data } = await response.json() as { data: Record<string, unknown>[] };
    return data;
  }, Date.now());
  console.log(JSON.stringify({ ...report, issues: breaches(report) }, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Reliability readout failed');
  process.exit(1);
}
