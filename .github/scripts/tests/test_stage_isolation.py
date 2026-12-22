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


def account(method, path, body=None, *, statuses=(200,)):
    if path == "workers/subdomain":
        return 200, {"subdomain": "example"}
    if method == "POST":
        return 200, {"uuid": str(uuid.UUID(int=1))}
    return 404, None


class TestSiteIsolation(unittest.TestCase):
    def test_a_test_site_holds_no_production_resource(self):
        names, deployed = set(), set()

        def wrangler(command, **_):
            config = json.loads(Path(command[command.index("--config") + 1]).read_text())
            names.add(config["name"])
            deployed.update(settings(config))

        with tempfile.TemporaryDirectory() as directory:
            bundle = Path(directory)
            for name in ("web/worker.js", "api/index.js", "migrations/0001.sql"):
                (bundle / name).parent.mkdir()
                (bundle / name).touch()
            web, api = deploy_sheets.configs(bundle, "0" * 40)
        production = settings(web) | settings(api)
        with (
            mock.patch.object(deploy_sheets, "cloudflare", account),
            mock.patch.object(deploy_sheets, "smoke"),
            mock.patch.object(deploy_sheets.subprocess, "run", wrangler),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            deploy_sheets.stage(web, api, "0" * 40, "sheetsfixture", "0" * 32)

        self.assertEqual(len(names), 2, "stage() must deploy both Workers")
        for path, value in sorted(production & deployed):
            if not may_share(path, value):
                with self.subTest(setting=path):
                    self.fail(
                        f"A test site would use production's {path} = {value!r}. Give it a test value in stage() in "
                        "deploy_sheets.py. If it names nothing in the Cloudflare account, add it to "
                        "CODE_SETTINGS in test_stage_isolation.py."
                    )


if __name__ == "__main__":
    unittest.main()
