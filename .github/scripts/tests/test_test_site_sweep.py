import datetime as dt, io, contextlib, json, unittest
import test_site_sweep as S

NOW = dt.datetime(2026, 12, 4, 15, 0, tzinfo=dt.timezone.utc)
def iso(h): return (NOW - dt.timedelta(hours=h)).strftime("%Y-%m-%dT%H:%M:%S.123456789Z")

class FakeCF:
    def __init__(self, scripts=(), d1=(), r2=(), domains=(), r2_full=(), kv=(), kv_seen=None, queues=(), hyperdrive=()):
        self.kv_marks = dict(kv_seen or {})
        self.data = {"workers/scripts": list(scripts), "d1/database": list(d1), "r2/buckets": list(r2),
                     "queues": list(queues), "storage/kv/namespaces": list(kv), "hyperdrive/configs": list(hyperdrive), "workers/domains": list(domains)}
        self.deleted, self.r2_full, self.a, self.t = [], set(r2_full), "acct", "tok"
        self.http = lambda *a, **k: (200, {})
    def get_all(self, path, key=None): return self.data[path]
    def kv_seen(self, ns_id, now):
        return self.kv_marks.setdefault(ns_id, now)
    def delete(self, path):
        self.deleted.append(path)
        if path.startswith("r2/buckets/") and path.split("/")[-1] in self.r2_full:
            return False, 409, {}
        return True, 200, {}

def run(cf, *args, prs=None):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        rc = S.main(["--project", "demo", *args], cf=cf, now=NOW, pr_lookup=lambda n: (prs or {}).get(n, "open"))
    return rc, out.getvalue()

class T(unittest.TestCase):
    def test_merged_pr_site_deleted_with_all_resources(self):
        cf = FakeCF(scripts=[{"id": "ts-demo-pr42-api", "created_on": iso(1), "modified_on": iso(1)}],
                    d1=[{"name": "ts-demo-pr42-db", "uuid": "u1", "created_at": iso(1)}],
                    r2=[{"name": "ts-demo-pr42-files", "creation_date": iso(1)}],
                    queues=[{"queue_name": "ts-demo-pr42-jobs", "queue_id": "q1", "created_on": iso(1)}],
                    hyperdrive=[{"name": "ts-demo-pr42-hd", "id": "h1", "created_at": iso(1)}])
        rc, out = run(cf, "--apply", prs={42: "merged"})
        self.assertEqual(rc, 0)
        self.assertEqual(cf.deleted, ["workers/scripts/ts-demo-pr42-api?force=true", "queues/q1", "hyperdrive/configs/h1", "d1/database/u1", "r2/buckets/ts-demo-pr42-files"])
    def test_open_recent_pr_kept(self):
        cf = FakeCF(scripts=[{"id": "ts-demo-pr7-api", "created_on": iso(2), "modified_on": iso(1)}])
        rc, out = run(cf, "--apply")
        self.assertEqual(cf.deleted, []); self.assertIn("keep", out)
    def test_idle_and_too_old_deleted(self):
        cf = FakeCF(scripts=[{"id": "ts-demo-invite-api", "created_on": iso(30), "modified_on": iso(25)},
                             {"id": "ts-demo-pr9-api", "created_on": iso(80), "modified_on": iso(1)}])
        run(cf, "--apply")
        self.assertEqual(sorted(cf.deleted), ["workers/scripts/ts-demo-invite-api?force=true", "workers/scripts/ts-demo-pr9-api?force=true"])
    def test_dry_run_deletes_nothing(self):
        cf = FakeCF(scripts=[{"id": "ts-demo-pr1-api", "created_on": iso(1), "modified_on": iso(1)}])
        rc, out = run(cf, prs={1: "closed"})
        self.assertEqual(cf.deleted, []); self.assertIn("would delete worker ts-demo-pr1-api", out)
    def test_other_projects_and_real_staging_untouched(self):
        cf = FakeCF(scripts=[{"id": "demo-api-staging", "created_on": iso(500), "modified_on": iso(500)},
                             {"id": "ts-otherapp-pr1-api", "created_on": iso(500), "modified_on": iso(500)}])
        run(cf, "--apply"); self.assertEqual(cf.deleted, [])
    def test_custom_domain_on_test_site_is_red(self):
        cf = FakeCF(scripts=[{"id": "ts-demo-pr3-api", "created_on": iso(1), "modified_on": iso(1)}],
                    domains=[{"id": "d1", "service": "ts-demo-pr3-api", "hostname": "x.example.com"}])
        rc, out = run(cf, "--apply")
        self.assertEqual(rc, 2)
        self.assertEqual(cf.deleted, ["workers/domains/d1", "workers/scripts/ts-demo-pr3-api?force=true"])

    def test_domain_listing_failure_stops_cleanup(self):
        cf = FakeCF(scripts=[{"id": "ts-demo-pr3-api", "created_on": iso(90)}])
        del cf.data["workers/domains"]
        with self.assertRaises(RuntimeError):
            original = cf.get_all
            def unavailable(path, key=None):
                if path == "workers/domains":
                    raise RuntimeError("domain inventory unavailable")
                return original(path, key)
            cf.get_all = unavailable
            run(cf, "--apply")
        self.assertEqual(cf.deleted, [])

    def test_domain_dry_run_reports_without_mutating(self):
        cf = FakeCF(domains=[{"id": "d1", "service": "ts-demo-pr3-api", "hostname": "test.example.com"}])
        rc, output = run(cf)
        self.assertEqual(rc, 2)
        self.assertIn("would detach", output)
        self.assertEqual(cf.deleted, [])
    def test_full_bucket_is_pending_not_failure(self):
        cf = FakeCF(r2=[{"name": "ts-demo-pr5-files", "creation_date": iso(1)}], r2_full={"ts-demo-pr5-files"})
        rc, out = run(cf, "--apply", prs={5: "merged"})
        self.assertEqual(rc, 0); self.assertIn("pending r2", out)
    def test_key_prefix_keeps_other_repositories_sites(self):
        cf = FakeCF(scripts=[{"id": "ts-riaklo-drivebeta-web", "created_on": iso(80), "modified_on": iso(80)},
                             {"id": "ts-riaklo-pr3-api", "created_on": iso(80), "modified_on": iso(80)}])
        with contextlib.redirect_stdout(io.StringIO()):
            rc = S.main(["--project", "riaklo", "--apply", "--key-prefix", "drive"],
                        cf=cf, now=NOW, pr_lookup=lambda n: "closed")
        self.assertEqual(rc, 0)
        self.assertEqual(cf.deleted, ["workers/scripts/ts-riaklo-drivebeta-web?force=true"])

    def test_only_limits_scope(self):
        cf = FakeCF(scripts=[{"id": "ts-demo-pr1-api", "created_on": iso(1), "modified_on": iso(1)},
                             {"id": "ts-demo-pr2-api", "created_on": iso(1), "modified_on": iso(1)}])
        run(cf, "--apply", "--only", "ts-demo-pr1", prs={1: "closed", 2: "closed"})
        self.assertEqual(cf.deleted, ["workers/scripts/ts-demo-pr1-api?force=true"])

class KV(unittest.TestCase):
    def test_kv_only_site_marked_then_deleted_when_old(self):
        cf = FakeCF(kv=[{"title": "ts-demo-cache-kv", "id": "k1"}])
        rc, out = run(cf, "--apply")  # first sight: marker written, kept
        self.assertEqual(cf.deleted, []); self.assertIn("k1", cf.kv_marks)
        cf.kv_marks["k1"] = NOW - dt.timedelta(hours=73)
        run(cf, "--apply")
        self.assertEqual(cf.deleted, ["storage/kv/namespaces/k1"])
    def test_kv_of_merged_pr_deleted_with_worker(self):
        cf = FakeCF(scripts=[{"id": "ts-demo-pr4-api", "created_on": iso(1), "modified_on": iso(1)}],
                    kv=[{"title": "ts-demo-pr4-kv", "id": "k4"}])
        run(cf, "--apply", prs={4: "merged"})
        self.assertEqual(cf.deleted, ["workers/scripts/ts-demo-pr4-api?force=true", "storage/kv/namespaces/k4"])
    def test_kv_of_other_project_untouched(self):
        cf = FakeCF(kv=[{"title": "demo-credentials", "id": "k9"}, {"title": "ts-otherapp-pr1-kv", "id": "k8"}])
        run(cf, "--apply"); self.assertEqual(cf.deleted, []); self.assertEqual(cf.kv_marks, {})
    def test_real_kv_marker_roundtrip(self):
        store = {}
        def http(m, url, tok, body=None, ctype=None):
            if m == "PUT": store[url] = json.loads(body); return 200, {}
            return (200, store[url]) if url in store else (404, {})
        cf = S.Cloudflare("t", "a", http=http)
        first = cf.kv_seen("n1", NOW)
        self.assertEqual(cf.kv_seen("n1", NOW + dt.timedelta(hours=5)), first)

class KVErr(unittest.TestCase):
    def test_read_error_keeps_clock_and_bad_marker_rewritten(self):
        calls = []
        def http(m, url, tok, body=None, ctype=None):
            calls.append(m)
            return (503, {}) if m == "GET" else (200, {})
        self.assertIsNone(S.Cloudflare("t", "a", http=http).kv_seen("n", NOW)); self.assertEqual(calls, ["GET"])
        http2 = lambda m, url, tok, body=None, ctype=None: (200, {"raw": "junk"}) if m == "GET" else (200, {})
        self.assertEqual(S.Cloudflare("t", "a", http=http2).kv_seen("n", NOW), NOW)

class P(unittest.TestCase):
    def test_paging_follows_pages_and_cursor_and_stops_on_repeat(self):
        calls = []
        def http(m, url, tok, body=None, ctype=None):
            calls.append(url)
            if "r2/buckets" in url:
                if "cursor=c1" in url:
                    return 200, {"result": {"buckets": [{"name": "b2"}]}, "result_info": {}}
                return 200, {"result": {"buckets": [{"name": "b1"}]}, "result_info": {"cursor": "c1"}}
            n = int(url.split("page=")[1].split("&")[0])
            if "d1" in url:  # 150 dbs, no total_pages
                return 200, {"result": [{"name": f"d{i}"} for i in range((n-1)*100, min(n*100, 150))], "result_info": {"total_count": 150}}
            return 200, {"result": [{"id": "same"}] * 100}  # ignores paging
        cf = S.Cloudflare("t", "a", http=http)
        self.assertEqual(len(cf.get_all("d1/database")), 150)
        self.assertEqual([b["name"] for b in cf.get_all("r2/buckets")], ["b1", "b2"])
        self.assertEqual(len(cf.get_all("workers/scripts")), 100)
    def test_keys_never_merge(self):
        p = "ts-demo-"
        self.assertEqual(S.site_key("ts-demo-pr1abc-api", p), "ts-demo-pr1abc")
        self.assertNotEqual(S.site_key("ts-demo-loginflow-api", p), S.site_key("ts-demo-loginv2-api", p))
    def test_naive_timestamp_is_utc(self):
        self.assertIsNotNone(S.ts("2026-12-04T10:00:00").tzinfo)
    def test_only_ignores_unrelated_domain_breach(self):
        cf = FakeCF(scripts=[{"id": "ts-demo-pr1-api", "created_on": iso(1), "modified_on": iso(1)}],
                    domains=[{"id": "d9", "service": "ts-demo-pr8-api", "hostname": "x.example.com"}])
        rc, out = run(cf, "--apply", "--only", "ts-demo-pr1", prs={1: "closed"})
        self.assertEqual(rc, 0); self.assertNotIn("workers/domains/d9", cf.deleted)

    def test_delete_site_removes_only_the_exact_fresh_site(self):
        cf = FakeCF(scripts=[{"id": "ts-demo-sheetspr5-web", "created_on": iso(1), "modified_on": iso(1)},
                             {"id": "ts-demo-sheetspr55-web", "created_on": iso(1), "modified_on": iso(1)}],
                    d1=[{"name": "ts-demo-sheetspr5-db", "uuid": "u5", "created_at": iso(1)}])
        rc, out = run(cf, "--key-prefix", "sheets", "--only", "ts-demo-sheetspr5", "--delete-site", "--apply")
        self.assertEqual(rc, 0)
        self.assertEqual(cf.deleted, ["workers/scripts/ts-demo-sheetspr5-web?force=true", "d1/database/u5"])
    def test_delete_site_needs_apply_and_an_exact_key(self):
        for args in (["--only", "ts-demo-sheetspr5"], ["--apply"], ["--apply", "--only", "ts-demo-pr5"],
                     ["--apply", "--only", "ts-demo-sheetspr5-web"]):
            with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                run(FakeCF(), "--key-prefix", "sheets", "--delete-site", *args)

if __name__ == "__main__":
    unittest.main()
