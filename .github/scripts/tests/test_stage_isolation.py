import contextlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock
import uuid

import deploy_sheets

CODE_SETTINGS = {
    "main", "compatibility_date", "compatibility_flags", "assets.directory",
    "vars.APP_NAME", "vars.GIT_SHA", "d1_databases.migrations_dir", "ratelimits.name",
}


def settings(value, path=""):
    if isinstance(value, dict):
        return {pair for key, item in value.items() for pair in settings(item, f"{path}.{key}".lstrip("."))}
    if isinstance(value, list):
        return {pair for item in value for pair in settings(item, path)}
    return {(path, value)} if isinstance(value, str) else set()


def may_share(path, value):
    flag = path.startswith("vars.") and value in ("true", "false")
    return flag or path in CODE_SETTINGS or path.endswith(".binding")


def release():
    with tempfile.TemporaryDirectory() as directory:
        bundle = Path(directory)
        for name in ("web/worker.js", "api/index.js", "migrations/0001.sql"):
            (bundle / name).parent.mkdir()
            (bundle / name).touch()
        return deploy_sheets.configs(bundle, "0" * 40)


@contextlib.contextmanager
def account():
    """Stand in for Cloudflare and yield the requests and Worker configs that reach it."""
    requests, deployed = [], []

    def cloudflare(method, path, body=None, *, statuses=(200,)):
        requests.append((method, path))
        if path == "workers/subdomain":
            return 200, {"subdomain": "example"}
        if method == "POST":
            return 200, {"uuid": str(uuid.UUID(int=1))}
        return 404, None

    def wrangler(command, **_):
        deployed.append(json.loads(Path(command[command.index("--config") + 1]).read_text()))

    with (
        mock.patch.object(deploy_sheets, "cloudflare", cloudflare),
        mock.patch.object(deploy_sheets, "smoke"),
        mock.patch.object(deploy_sheets.subprocess, "run", wrangler),
        contextlib.redirect_stdout(io.StringIO()),
    ):
        yield requests, deployed


class TestSiteIsolation(unittest.TestCase):
    def test_a_test_site_holds_no_production_resource(self):
        web, api = release()
        production = settings(web) | settings(api)
        with account() as (_, deployed):
            deploy_sheets.stage(web, api, "0" * 40, "sheetsfixture", "0" * 32)

        self.assertEqual(len({config["name"] for config in deployed}), 2, "stage() must deploy both Workers")
        for path, value in sorted(production & settings(deployed)):
            if not may_share(path, value):
                with self.subTest(setting=path):
                    self.fail(
                        f"A test site would use production's {path} = {value!r}. Give it a test value in stage() in "
                        "deploy_sheets.py. If it names nothing in the Cloudflare account, add it to "
                        "CODE_SETTINGS in test_stage_isolation.py."
                    )

    def test_a_setting_with_no_test_value_stops_the_site_before_it_exists(self):
        for setting, add in {
            "web r2_buckets": lambda web, _: web.update(
                r2_buckets=[{"binding": "EXPORTS", "bucket_name": "exports"}]),
            "api ai": lambda _, api: api.update(ai={"binding": "AI"}),
            "api d1_databases.ARCHIVE": lambda _, api: api["d1_databases"].append(
                {"binding": "ARCHIVE", "database_name": "archive"}),
            "api vars.KOFRA_BUCKET": lambda _, api: api["vars"].update(KOFRA_BUCKET="sheets"),
            "web observability.logs.destinations": lambda web, _: web["observability"]["logs"].update(
                destinations=["logs"]),
        }.items():
            with self.subTest(setting=setting), account() as (requests, deployed):
                web, api = release()
                add(web, api)
                with self.assertRaisesRegex(RuntimeError, setting):
                    deploy_sheets.stage(web, api, "0" * 40, "sheetsfixture", "0" * 32)
                self.assertEqual((requests, deployed), ([], []))


if __name__ == "__main__":
    unittest.main()
