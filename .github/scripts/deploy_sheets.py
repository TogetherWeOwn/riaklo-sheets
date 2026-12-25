"""Publish the checked Sheets bundle to production or to a workers.dev test site."""

import argparse
from contextlib import ExitStack
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile
import time
import tomllib
import urllib.error
import urllib.request
from urllib.parse import urlsplit
import uuid

from test_site_sweep import CF, http

ROOT = Path(__file__).resolve().parents[2]
WRANGLER = os.environ.get("SHEETS_WRANGLER", str(ROOT / "web/node_modules/.bin/wrangler"))
BEACON = b"https://static.cloudflareinsights.com/beacon.min.js"
# A test site may hold only these settings, each of this type. stage() replaces them, or they name
# nothing in the Cloudflare account. None allows no value.
COMMON_SETTINGS = {
    "name": str, "main": str, "compatibility_date": str, "compatibility_flags": [str],
    "workers_dev": bool, "preview_urls": bool, "routes": [None],
    "observability": {
        "enabled": bool, "head_sampling_rate": (int, float), "redact_query_string": bool,
        "logs": {"enabled": bool, "invocation_logs": bool}, "traces": {"enabled": bool},
    },
}
TEST_SETTINGS = {
    "web": COMMON_SETTINGS | {
        "vars": {"APP_NAME": str, "GIT_SHA": str, "SHEETS_ORIGIN": str},
        "assets": {"directory": str, "binding": str},
        "services": [{"binding": str, "service": str}],
        "ratelimits": [{"name": str, "namespace_id": str, "simple": {"limit": int, "period": int}}],
        "analytics_engine_datasets": [{"binding": str, "dataset": str}],
    },
    "api": COMMON_SETTINGS | {
        "vars": {"GIT_SHA": str},
        "triggers": {"crons": [str]},
        "d1_databases": [{"binding": str, "database_name": str, "database_id": str, "migrations_dir": str}],
    },
}


def cloudflare(method, path, body=None, *, statuses=(200,)):
    account = os.environ["CLOUDFLARE_ACCOUNT_ID"]
    status, envelope = http(method, f"{CF}/accounts/{account}/{path}", os.environ["CLOUDFLARE_API_TOKEN"], body)
    if status not in statuses or (status not in (204, 404) and envelope.get("success") is not True):
        raise RuntimeError(f"Cloudflare {method} {path} returned HTTP {status}")
    return status, envelope.get("result")


def release_config(path, entry):
    config = tomllib.loads(path.read_text())
    production = config.pop("env")["production"]
    config.pop("build", None)
    config.update(production)
    if config["workers_dev"] or config["preview_urls"] or config["routes"]:
        raise RuntimeError("The checked-in release profiles must have public ingress off")
    if any(config["vars"][flag] != "false" for flag in ("SHEETS_TEST_ENABLED", "DATA_LIFECYCLE_ENABLED")):
        raise RuntimeError("This pipeline requires the editor and lifecycle to remain dormant")
    if not entry.is_file():
        raise RuntimeError(f"Missing Worker bundle entry {entry.name}")
    config["main"] = str(entry)
    return config


def configs(bundle, sha):
    web = release_config(ROOT / "web/wrangler.toml", bundle / "web/worker.js")
    api = release_config(ROOT / "workers/api/wrangler.toml", bundle / "api/index.js")
    if any(
        api["vars"][flag] != "false"
        for flag in ("REVISION_COMPACTION_ENABLED", "REVISION_BYTES_ENABLED")
    ):
        raise RuntimeError("Revision compaction and byte optimization must stay dormant.")
    if web["services"] != [{"binding": "SHEETS", "service": api["name"]}]:
        raise RuntimeError("The web Worker must bind the release API Worker")
    databases = api.get("d1_databases")
    if not isinstance(databases, list) or not databases or not isinstance(databases[0], dict):
        raise RuntimeError("api d1_databases must hold the SHEETS_DB database")
    if not list((bundle / "migrations").glob("*.sql")):
        raise RuntimeError("The bundle must include D1 migrations")
    web["assets"]["directory"] = str(bundle / "assets")
    web["vars"]["GIT_SHA"] = api["vars"]["GIT_SHA"] = sha
    api["d1_databases"][0]["migrations_dir"] = str(bundle / "migrations")
    return web, api


def deploy(config, *, dry_run=False, beacon_token=None):
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "wrangler.json"
        path.write_text(json.dumps(config))
        options = ["--config", str(path)]
        if dry_run:
            options.append("--dry-run")
        if beacon_token:
            secrets_path = path.with_name("secrets.json")
            secrets_path.write_text(json.dumps({"CF_WEB_ANALYTICS_TOKEN": beacon_token}))
            options.extend(["--secrets-file", str(secrets_path)])
        subprocess.run([WRANGLER, "deploy", "--no-bundle", *options], cwd=ROOT, check=True)


def migrate_and_deploy(web, api, beacon_token):
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "wrangler.json"
        path.write_text(json.dumps(api))
        subprocess.run(
            [WRANGLER, "d1", "migrations", "apply", "SHEETS_DB", "--remote", "--config", str(path)],
            cwd=ROOT, check=True,
        )
    deploy(api)
    deploy(web, beacon_token=beacon_token)


def smoke(origin, sha, beacon_token):
    for path, expected_status in (("/", 200), ("/support", 200), ("/release-proof-missing", 404)):
        request = urllib.request.Request(origin + path, headers={
            "Accept": "text/html", "User-Agent": "Sheets-Release/1.0",
        })
        for attempt in range(30):
            try:
                response = urllib.request.urlopen(request, timeout=10)
            except urllib.error.HTTPError as error:
                response = error
            with response:
                body = response.read()
                headers = response.headers
                if response.status == expected_status and headers.get("x-app-revision") == sha:
                    break
            if attempt < 29:
                time.sleep(5)
        else:
            raise RuntimeError(f"{path} did not return HTTP {expected_status} on the release revision")
        if not headers.get("content-type", "").startswith("text/html"):
            raise RuntimeError(f"{path} did not serve HTML")
        if body.count(BEACON) != 1 or beacon_token.encode() not in body:
            raise RuntimeError(f"{path} did not serve exactly one configured Web Analytics beacon")
        request_id = str(uuid.UUID(headers["x-request-id"]))
        if expected_status >= 400:
            marker = rb'<code data-request-id(?:="")?>' + request_id.encode() + rb'</code>'
            if not re.search(marker, body):
                raise RuntimeError(f"{path} did not show the response request ID")
            print(f"HTTP {expected_status} request ID {request_id}, Ray {headers.get('cf-ray')}", flush=True)
    print(f"HTML and Web Analytics smoke passed at {origin}, revision {sha}.", flush=True)


def delete_resource(path):
    cloudflare("DELETE", path, statuses=(200, 204, 404))


def setting_faults(value, shape, path):
    """Name each part of a setting that its shape does not allow."""
    if shape is None:
        return [f"{path} has no test value"]
    if isinstance(shape, list) and isinstance(value, list):
        return [fault for entry in value for fault in setting_faults(entry, shape[0], path)]
    if isinstance(shape, dict) and isinstance(value, dict):
        return [fault for name, item in value.items()
                for fault in setting_faults(item, shape.get(name), f"{path}.{name}")]
    if isinstance(shape, (dict, list)) or not isinstance(value, shape):
        return [f"{path} is malformed"]
    return []


def entries(config, section):
    value = config.get(section)
    return [entry for entry in value if isinstance(entry, dict)] if isinstance(value, list) else []


def require_test_values(web, api):
    """Refuse a setting that a test site would take over from production."""
    faults = []
    for role, config in (("web", web), ("api", api)):
        named = {name: value for name, value in config["vars"].items() if value not in ("true", "false")}
        for name, value in {**config, "vars": named}.items():
            faults += setting_faults(value, TEST_SETTINGS[role].get(name), f"{role} {name}")
    databases = entries(api, "d1_databases")
    faults += ["api d1_databases.database_name is missing" for entry in databases if "database_name" not in entry]
    # stage() replaces only the first entry of these sections.
    for path, found, binding in (
        ("web services", entries(web, "services"), "SHEETS"), ("api d1_databases", databases, "SHEETS_DB"),
    ):
        names = [entry.get("binding") for entry in found]
        if names != [binding]:
            faults.append(f"{path} must hold {binding} once and nothing else, not {names}")
    if faults:
        raise RuntimeError(f"A test site cannot use the release profile: {'; '.join(faults)}")


def stage(web, api, sha, key, beacon_token, keep=False):
    require_test_values(web, api)
    prefix = f"ts-riaklo-{key}"
    _, host = cloudflare("GET", "workers/subdomain")
    subdomain = host["subdomain"]
    if not re.fullmatch(r"[a-z0-9-]+", subdomain):
        raise RuntimeError("The staging account needs a workers.dev subdomain")
    web["name"], api["name"] = f"{prefix}-web", f"{prefix}-api"
    origin = f"https://{web['name']}.{subdomain}.workers.dev"
    web["workers_dev"] = True
    # A test site, and with previews a PR's own Worker, must not write to production's
    # dataset or spend its sign-in rate limit.
    for dataset in web.get("analytics_engine_datasets", []):
        dataset["dataset"] = "sheets_test_requests"
    for limit in web.get("ratelimits", []):
        limit["namespace_id"] = "21400"
    web["vars"]["SHEETS_ORIGIN"] = origin
    web["services"][0]["service"] = api["name"]
    api.pop("triggers", None)
    worker_paths = [f"workers/scripts/{config['name']}" for config in (api, web)]
    for path in worker_paths:
        status, _ = cloudflare("GET", f"{path}/settings", statuses=(200, 404))
        if status != 404:
            raise RuntimeError(f"The isolated Worker name is already in use: {path}")
    database = api["d1_databases"][0]
    database["database_name"] = f"{prefix}-db"
    _, created = cloudflare("POST", "d1/database", {"name": database["database_name"]}, statuses=(200, 201))
    database["database_id"] = str(uuid.UUID(created["uuid"]))
    database_path = f"d1/database/{database['database_id']}"
    with ExitStack() as cleanup:
        for path in (database_path, *worker_paths):
            cleanup.callback(delete_resource, path)
        migrate_and_deploy(web, api, beacon_token)
        smoke(origin, sha, beacon_token)
        if keep:
            # A failure above still deletes the partial site; a PR preview stays up
            # until its cleanup workflow removes it.
            cleanup.pop_all()
            with open(os.environ.get("GITHUB_OUTPUT", os.devnull), "a") as output:
                output.write(f"web_url={origin}\n")
            return
    for path in (database_path, *(f"{path}/settings" for path in worker_paths)):
        status, _ = cloudflare("GET", path, statuses=(200, 404))
        if status != 404:
            raise RuntimeError(f"Test site cleanup did not remove {path}")
    print(f"Verified the test Workers and migrated D1 database for {prefix} are absent.", flush=True)


def production(web, api, sha, beacon_token):
    # Only the production workflow, running main's own commit, may deploy production.
    ref = os.environ.get("GITHUB_REF", "")
    workflow = os.environ.get("GITHUB_REPOSITORY", "") + f"/.github/workflows/deploy-production.yml@{ref}"
    if (
        ref != "refs/heads/main"
        or os.environ.get("GITHUB_WORKFLOW_REF") != workflow
        or os.environ.get("GITHUB_SHA") != sha
        or os.environ.get("SHEETS_PRODUCTION_LIVE") != "true"
        or os.environ.get("SHEETS_CORE_PROD_LIVE") != "true"
        or not beacon_token
    ):
        raise RuntimeError("Production requires the deploy-production workflow, launch flags and Web Analytics token")
    origin = web["vars"]["SHEETS_ORIGIN"]
    domain = urlsplit(origin).hostname
    if not domain or not re.fullmatch(r"[a-z0-9.-]+", domain) or origin != f"https://{domain}":
        raise RuntimeError("The release config must contain the HTTPS Custom Domain origin")
    database = api["d1_databases"][0]
    database_id = str(uuid.UUID(os.environ["SHEETS_PRODUCTION_D1_ID"]))
    _, remote = cloudflare("GET", f"d1/database/{database_id}")
    if remote["name"] != database["database_name"]:
        raise RuntimeError("The production database does not match the release config")
    database["database_id"] = database_id
    web["routes"] = [{"pattern": domain, "custom_domain": True}]
    migrate_and_deploy(web, api, beacon_token)
    smoke(origin, sha, beacon_token)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", choices=("test", "production", "dry-run"))
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--site-key", default="sheetsprodpipe")
    parser.add_argument("--keep", action="store_true", help="leave the test site up after the smoke passes")
    parser.add_argument("--sha", help="revision the test site reports, for a bundle built from another commit")
    args = parser.parse_args()
    if (args.keep or args.sha) and args.target != "test":
        parser.error("--keep and --sha apply to the test target only")
    if args.sha and not re.fullmatch(r"[0-9a-f]{40}", args.sha):
        parser.error("--sha must be a full commit SHA")
    sha = args.sha or subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    web, api = configs(args.bundle.resolve(), sha)
    if args.target == "dry-run":
        api["d1_databases"][0]["database_id"] = "00000000-0000-0000-0000-000000000000"
        deploy(api, dry_run=True)
        deploy(web, dry_run=True)
        return
    token = os.environ.get("CF_WEB_ANALYTICS_TOKEN")
    if token and not re.fullmatch(r"[a-fA-F0-9]{32}", token):
        parser.error("Web Analytics tokens must be 32 hexadecimal characters")
    if args.target == "test":
        if not re.fullmatch(r"sheets[a-z0-9]{1,24}", args.site_key):
            parser.error("The test site requires a Sheets-prefixed row slug")
        stage(web, api, sha, args.site_key, token or secrets.token_hex(16), args.keep)
    else:
        production(web, api, sha, token)


if __name__ == "__main__":
    main()
