#!/usr/bin/env bash
# Builds the Sheets release bundle that CI checks and the production and preview deploys ship:
# the Rust API Worker, the SvelteKit web Worker and its assets, and the D1
# migrations, then dry-runs it with .github/scripts/deploy_sheets.py.
# Usage: scripts/build-release-bundle.sh <output-dir>
# Needs `npm ci` in web/ first. Leaves <output-dir>/sheets-release.tar.gz, the
# unpacked bundle in <output-dir>/bundle, and the full web Worker dry-run output
# (what the Worker-level tests load) in <output-dir>/web-worker.
set -euo pipefail

out="${1:?usage: scripts/build-release-bundle.sh <output-dir>}"
mkdir -p "$out"
out=$(cd "$out" && pwd)
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
export WRANGLER_SEND_METRICS=false

if ! command -v worker-build >/dev/null || ! worker-build --version | grep -q '0\.9\.0'; then
  cargo install worker-build --version 0.9.0 --locked
fi
(cd "$root/workers/api" && worker-build --release -- --locked)

web_worker="$out/web-worker"
rm -rf "$web_worker"
(
  cd "$root/web"
  npm run build
  # Use the app's Worker wrapper around the SvelteKit adapter build.
  rm -f .wrangler/deploy/config.json
  npx --no-install wrangler deploy --config wrangler.toml --dry-run --outdir "$web_worker"
)

bundle="$out/bundle"
rm -rf "$bundle"
mkdir -p "$bundle/api" "$bundle/web"
cp "$web_worker/worker.js" "$web_worker/"*.{html,wasm} "$bundle/web/"
cp "$root"/workers/api/build/{index.js,index_bg.wasm} "$bundle/api/"
cp -R "$root/web/.svelte-kit/cloudflare/client" "$bundle/assets"
cp -R "$root/workers/api/migrations" "$bundle/migrations"
python3 -B "$root/.github/scripts/deploy_sheets.py" dry-run "$bundle"
tar -czf "$out/sheets-release.tar.gz" -C "$bundle" .
echo "Wrote $out/sheets-release.tar.gz"
