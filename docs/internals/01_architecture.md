# Architecture

- **Web Worker** (`web/`, SvelteKit): the grid and sheet pages. It is the only public entry.
- **API Worker** (`workers/api/`, Rust, D1): sheets and their revisions. It is private and trusts only the web Worker's binding.
- **Formulas** (`crates/formulas/`): parsing, evaluation, and CSV import and export. `crates/formulas-wasm/` compiles it to WebAssembly for the grid.
- **Uptime watch** (`workers/reliability/`).
- Accounts, billing, entitlements and the shell come from the core repo, pinned by tag and commit.

## Durable decisions

- The head advances only on the expected revision, so two editors never overwrite each other silently, and a failed write leaves the last confirmed sheet readable.
- Formulas evaluate in one place, `crates/formulas`, so the grid and exports agree. The web app runs it as WebAssembly in the browser and in the web Worker, so the page policy allows `'wasm-unsafe-eval'`.
- A sheet within the 128 KiB save limit can have over 100 MB of formula results, and a Worker has 128 MB. A long result therefore refers to the cells it joins, and the web app reads one result at a time. Do not collect every result, in Rust or in JavaScript. Putting a long result together can visit thousands of cells, so read it through `Text::whole`, which reuses up to 4 MiB of them until the next calculation.
