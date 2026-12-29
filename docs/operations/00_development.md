# Development

## First checkout

Run `bash scripts/setup-worktree.sh` through the T3 setup action, or `cargo fetch --locked` and `npm ci` in `web/`. Both need read access to TogetherWeOwn/riaklo, because the Rust API pins `suite-core` by tag and `kofra-s3` by commit, and the web app pins `suite-web-shell` by commit.

`npm run build` and `npx vite dev` in `web/` compile `crates/formulas` for the grid, so they need the pinned Rust toolchain. Restart `vite dev` after you change the crate.

CI runs `make check` for Rust and, in `web/`, `npm run check`, then builds the release bundle with `bash scripts/build-release-bundle.sh <dir>`.
