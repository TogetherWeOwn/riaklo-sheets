---
title: Project Conventions
model: gpt-6-1-sol
reasoning: low
input: incremental
tools:
  - browse_code
  - modify_pr
include:
  - "**/*.rs"
  - "web/src/**"
  - "web/worker.ts"
exclude:
  - "**/tests/**"
requires:
  - Check
maxBudgetPerRun: 5
maxBudgetPerPR: 25
conclusion: neutral
showToolCalls: true
---

# Project conventions review

- The sheet head advances only on the expected revision; a failed write leaves the last confirmed sheet readable.
- The API Worker trusts only the web Worker's binding.
- A formula function lives in `crates/formulas`, never only in the web grid.
- A schema change is a new numbered migration; an applied migration is never edited.
- Tokens, session cookies and storage credentials stay on the server; none reaches browser code.
- Every error page and error response carries a request ID, and every page loads Cloudflare Web Analytics.
- Tests and fixtures use synthetic members only.
- No `unwrap()` or `unsafe` in non-test Rust.
