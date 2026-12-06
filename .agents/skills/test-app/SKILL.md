---
name: test-app
description: Use when a change to Riaklo Sheets must be checked in a real deployment, not only by unit tests.
---

Build the release bundle with `bash scripts/build-release-bundle.sh <dir>` and follow [docs/operations/test-site.md](../../../docs/operations/test-site.md) for an isolated workers.dev lane with a synthetic member. Run `node tests/test-site-smoke.mjs <web-origin> <issuer-origin> <sha> save` in `web/` (then `interrupt` and `recover`), and record the request IDs it prints.
