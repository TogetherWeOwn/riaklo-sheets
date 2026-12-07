#!/usr/bin/env bash
# Deploys main to production. Called by .github/workflows/deploy-production.yml.
# Builds the bundle and promotes it to the production Custom Domain
# (deploy_sheets.py production). Refuses unless the production environment sets
# SHEETS_PRODUCTION_LIVE=true and SHEETS_CORE_PROD_LIVE=true.
# Needs `npm ci` in web/ first, and the Cloudflare credentials of the production
# GitHub environment in the step env.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
out="$(mktemp -d)"
trap 'rm -rf -- "$out"' EXIT

bash "$root/scripts/build-release-bundle.sh" "$out"
mkdir "$out/deploy"
tar -xzf "$out/sheets-release.tar.gz" -C "$out/deploy"
export SHEETS_WRANGLER="$root/web/node_modules/.bin/wrangler"
export WRANGLER_SEND_METRICS=false

python3 -B "$root/.github/scripts/deploy_sheets.py" production "$out/deploy"
