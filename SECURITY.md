# Security

Report vulnerabilities privately through GitHub:
[report a vulnerability](https://github.com/TogetherWeOwn/riaklo-sheets/security/advisories/new). The
[security policy](.github/SECURITY.md) covers disclosure and safe harbor.

The rest of this file is for agents and maintainers auditing Riaklo Sheets or triaging
reports. It defines who is trusted with what, which boundaries a real finding
crosses, and what is intended. The reasoning behind each boundary lives in
[architecture](docs/internals/01_architecture.md),
in their area.

## The model in one paragraph

Sheets's web Worker (`web/`) is the only public entry. It trusts a member session in the `__Host-sheet-session` cookie, encrypted with `SHEETS_COOKIE_KEY` after sign-in at the Riaklo core issuer as the `CORE_CLIENT_ID` app and rechecked through the core binding; the Cloudflare account; and the GitHub environment secrets. The API Worker (`workers/api/`) has no public route and trusts only the web Worker's service binding. It keys every record to the signed-in member and alone holds the Kofra credentials, so the browser never holds a storage credential. A member reads and changes only their own sheets, and the head advances only on the expected revision, so a write never silently overwrites another. Entitlements come from the core API, and account closures arrive from core with `ACCOUNT_CLOSURE_CONSUMER_KEY`. Out of scope: the Riaklo core repository's sign-in, accounts and billing, Kofra storage itself, Stripe's and Cloudflare's own platforms, and findings that need a stolen session cookie or key.

## How to audit and triage

- Name the precondition first: an anonymous visitor, a signed-in member, or the core API.
- Read tests and comments beside the code before calling a behaviour a defect.
  They show author intent and are evidence, not a decision: a test can pin a
  behaviour nobody chose, and a comment can be stale. Only this file and the
  docs say what is intended. If only a test or comment supports a behaviour,
  report it and say so.
- Follow the claim to its effect. A guard in a caller, a schema, or a version
  check elsewhere often means the cited lines cannot do what the report says.
- Rate severity by what the attacker gains.
- Score severity with CVSS v3.1 and report it with GitHub's advisory levels: critical (9.0–10.0),
  high (7.0–8.9), moderate (4.0–6.9) or low (0.1–3.9).
- Check the reported commit against `main`. Reports often trail fixes.
- Prove a finding with a failing test at the lowest layer that shows it, as
  [Verifying](AGENTS.md#verifying) describes. Do not run a PoC against
  the production D1 database and the Kofra bucket or any live environment; use a dev server on seeded data.
- Treat report attachments as untrusted. Extract them into an empty directory
  outside the worktree and read PoCs before running anything.
- Fix confirmed findings rather than filing them. Keep advisory details out of
  public PRs until the fix ships.
- When a boundary here changes, update this file and the internal doc that
  explains it in the same PR.
