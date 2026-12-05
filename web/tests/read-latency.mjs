import assert from 'node:assert/strict';

export const budgets = { history: 200, open: 500 };

function summarize(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const percentile = (fraction) => Number(sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(2));
  return { count: sorted.length, p50: percentile(.5), p95: percentile(.95), max: percentile(1) };
}

// Cold is the first request of a fresh session. Warm repeats it with that session.
// History wall time ends after the SvelteKit data body. Open ends at the first
// HTML byte, which SvelteKit sends only after the saved body has loaded.
export async function measureReads(send, session, { sheet, marker, sampleCount }) {
  const query = `?sheet=${sheet}`;
  async function history(cookie) {
    const started = performance.now();
    const response = await send(`/versions/__data.json${query}`, cookie);
    const text = await response.text();
    const elapsed = performance.now() - started;
    assert.equal(response.status, 200, `History failed: ${text.slice(0, 300)}`);
    assert.match(text, /"versions"/);
    return elapsed;
  }
  async function open(cookie) {
    const started = performance.now();
    const response = await send(`/${query}`, cookie);
    if (response.status !== 200 || !response.body) {
      assert.fail(`Open failed with ${response.status}: ${(await response.text()).slice(0, 300)}`);
    }
    const reader = response.body.getReader();
    const first = await reader.read();
    const elapsed = performance.now() - started;
    const decoder = new TextDecoder();
    let html = decoder.decode(first.value, { stream: true });
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      html += decoder.decode(chunk.value, { stream: true });
    }
    html += decoder.decode();
    assert.ok(html.includes(marker), 'Open must return the saved body');
    return elapsed;
  }
  const samples = { history: { cold: [], warm: [] }, open: { cold: [], warm: [] } };
  for (let index = 0; index < sampleCount; index += 1) {
    for (const [name, read] of [['history', history], ['open', open]]) {
      const cookie = await session();
      samples[name].cold.push(await read(cookie));
      samples[name].warm.push(await read(cookie));
    }
  }
  const report = {};
  for (const [name, phases] of Object.entries(samples)) {
    report[name] = { cold: summarize(phases.cold), warm: summarize(phases.warm) };
  }
  return report;
}

export function checkBudgets(report) {
  for (const [name, budget] of Object.entries(budgets)) {
    for (const phase of ['cold', 'warm']) {
      assert.ok(report[name][phase].p95 <= budget,
        `${name} ${phase} p95 ${report[name][phase].p95} ms exceeds ${budget} ms`);
    }
  }
}
