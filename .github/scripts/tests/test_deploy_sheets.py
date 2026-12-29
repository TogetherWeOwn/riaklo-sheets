import contextlib, io, json, tempfile, unittest, uuid
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import deploy_sheets as D

HEAD, SUPPLIED = "a" * 40, "b" * 40
DATABASE_ID = str(uuid.UUID(int=43))
ENVIRONMENT = {
    "CLOUDFLARE_ACCOUNT_ID": "synthetic", "CLOUDFLARE_API_TOKEN": "synthetic", "CF_WEB_ANALYTICS_TOKEN": "0" * 32,
    "GITHUB_REPOSITORY": "o/r", "GITHUB_REF": "refs/heads/main", "GITHUB_SHA": HEAD,
    "GITHUB_WORKFLOW_REF": "o/r/.github/workflows/deploy-production.yml@refs/heads/main",
    "SHEETS_PRODUCTION_D1_ID": DATABASE_ID, "SHEETS_PRODUCTION_LIVE": "true", "SHEETS_CORE_PROD_LIVE": "true",
}


class ReleaseRevision(unittest.TestCase):
    def deploy(self, *args):
        """Run the release against a fake Cloudflare and return the revision Wrangler receives for each Worker."""
        revisions = {}

        def http(method, url, token, body=None):
            if url.endswith("/settings"):
                return 404, {}
            return 200, {"success": True, "result": {"subdomain": "synthetic", "uuid": DATABASE_ID, "name": "sheets-db"}}

        def wrangler(command, **_):
            if command[1] == "deploy":
                config = json.loads(Path(command[command.index("--config") + 1]).read_text())
                revisions[config["name"]] = config["vars"].get("GIT_SHA")

        with tempfile.TemporaryDirectory() as directory:
            for name in ("web/worker.js", "api/index.js", "migrations/0001.sql"):
                path = Path(directory, name)
                path.parent.mkdir()
                path.touch()
            with (mock.patch.dict("os.environ", ENVIRONMENT, clear=True),
                  mock.patch("sys.argv", ["deploy_sheets.py", args[0], directory, *args[1:]]),
                  mock.patch.multiple(D, http=http, smoke=mock.DEFAULT,
                                      subprocess=SimpleNamespace(run=wrangler, check_output=lambda *_, **__: HEAD)),
                  contextlib.redirect_stdout(io.StringIO())):
                D.main()
        return revisions

    def test_both_workers_name_the_commit_they_were_released_from(self):
        self.assertEqual(self.deploy("production"), {"sheets-web": HEAD, "sheets-api": HEAD})
        self.assertEqual(self.deploy("test", "--site-key", "sheetspr43", "--keep", "--sha", SUPPLIED),
                         {"ts-riaklo-sheetspr43-web": SUPPLIED, "ts-riaklo-sheetspr43-api": SUPPLIED})


if __name__ == "__main__":
    unittest.main()
