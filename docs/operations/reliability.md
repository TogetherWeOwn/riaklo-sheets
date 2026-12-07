# Reliability watch

The private scheduled Worker fetches the public landing page and `/support` every five minutes. Each must return HTTP 200, HTML with the expected page marker, and an application request ID. A redirect, fetch error or eight-second timeout fails the check. A public slot succeeds only when both pages pass. Duplicate deliveries count once per slot, with failures taking precedence.

The uptime target is at least **99.9% over 30 days**. A passing window also needs zero missing slots. The signed-in target is **below 0.5% HTTP 5xx over seven days**, with a complete window and a nonzero request count. Analytics Engine weights sampled signed-in counts. The web Worker records one numeric status per application request after validating the account session and entitlement response. For SvelteKit navigation data, an embedded server failure counts as 5xx even when the response carrying it has HTTP 200. Failures before verification, Worker terminations before a response, and errors after streaming starts are tracked in Workers Logs and Traces. Check those signals if the application rate drops during an incident.

## Seven-day readout

From the repository root with Node 24, use an Account Analytics Read token in `CLOUDFLARE_API_TOKEN` and the matching `CLOUDFLARE_ACCOUNT_ID`.

```sh
node workers/reliability/readout.ts REQUESTS_DATASET UPTIME_DATASET MONITORING_START
```

Use the monitor's dataset names and fixed UTC start. The JSON reports the monitoring start and exclusive UTC window end, public and per-route counts over seven and 30 days, and seven-day verified request and 5xx counts. Record the expected, observed, failed and missing probe slots alongside the uptime percentage. Record the signed-in numerator, denominator and percentage, which is `null` for zero requests. Mark a window incomplete until it covers the full duration and record the issues and accepted alert keys. The readout lags by five to ten minutes for ingestion.

## Staging drill

Use an unused app-prefixed test-site slug covered by the hourly sweep. Use only `workers.dev` ingress for the web Worker and any test alert receiver. Give the web Worker a dedicated `RELIABILITY_REQUESTS` dataset and set `RELIABILITY_SIGNALS_ENABLED=true`. Keep unrelated features disabled. Use a synthetic core session and private storage service. Send a successful signed-in read and repeat the read with storage returning HTTP 503 after session verification. Also exercise the same failure through `/__data.json`, which carries the editor error in an HTTP 200 response. Also check a guest request is excluded from the signed-in totals. The injected failure belongs in the disposable storage fixture.

Deploy the monitor with the test site's `-monitor` name, `workers_dev = false`, `preview_urls = false`, and empty routes. Set `APP_ORIGIN` to the exact test web origin and `REQUESTS_DATASET` to the web Worker's dataset. Bind `UPTIME` to a separate dataset matching `UPTIME_DATASET`. Set `MONITORING_START` to a five-minute UTC boundary after cron propagation. Enable `*/5 * * * *` for probes and `2,17,32,47 * * * *` for evaluation. Supply `ALERT_URL` and `ALERT_KEY` as Worker secrets. Use an authenticated synthetic receiver that deduplicates on `Idempotency-Key`.

Record the deployed web revision, a scheduled probe with both pages passing, the readout counts and the receiver's accepted `signed_in_5xx_breach` alert. Delete and verify removal of all test-site resources after recording proof. Synthetic aggregate Analytics Engine events expire under Cloudflare's retention policy.

## Live activation

The checked-in production monitor has cron and ingress disabled. The web Worker's production signal flag is off. Through the protected app release, obtain the Privacy & Legal Officer's check for live member-data processing, enable the web signal flag, supply the operator HTTPS alert endpoint and bearer key as Worker secrets, set the UTC monitoring start, and enable the two schedules. Verify the first probe and evaluation. Suspend alerting and probes by removing the monitor's triggers through the release path. The endpoint must accept authenticated JSON POSTs and deduplicate alerts for the same issue set within each UTC hour. Keep keys out of the endpoint URL.

Search Workers Logs for `reliability_probe`, `reliability_evaluation` and `reliability_alert`. The evaluator alerts on a threshold breach, a probe gap within the latest hour, or an Analytics query failure. A failed delivery fails the evaluation so that a later scheduled run can retry while the issue persists. Each app runs 288 probe invocations, 576 public requests and up to 192 SQL queries per day. The monitor uses no AI services.

To investigate a visible request ID, search the web and API Worker logs for `event` `sheet_request_failed` with that `requestId`. Server errors log at error level with the status, method, a fixed route label and a fixed `cause`, such as `D1 request failed`; unrecognised application messages log as `Application error`. Client errors log at warn level. Logs never include query strings, unknown paths or D1 and runtime error text.
