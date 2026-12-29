"""Offline contract checks. The provider and the Ploydok control plane are fakes."""

import contextlib
import copy
import io
import json
import os
import unittest
from unittest.mock import patch

import ploydok_project as cli
from project_spec import Problem, check, exact_keys

SHA = "d" * 40
SPEC: dict = {
    "workspace": "example",
    "project": "Example",
    "environment": "QA",
    "databases": [{"name": "pg", "kind": "postgres"}],
    "apps": [
        {
            "name": "api",
            "provider": "github",
            "repo": "example/api",
            "branch": "main",
            "target": ".",
            "context": ".",
            "dockerfile": "docker/Dockerfile",
            "port": 8000,
            "health": "/ready",
            "database": "pg",
            "variables": {"APP_SECRET": {"generate": True}},
        },
        {
            "name": "web",
            "provider": "gitlab",
            "repo": "team/group/site",
            "branch": "main",
            "target": "apps/web",
            "context": ".",
            "dockerfile": "apps/web/Dockerfile",
            "port": 3000,
            "health": "/health",
            "variables": {
                "API_URL": {"service": "api"},
                "PUBLIC_LABEL": {"value": "demo", "phase": "build"},
            },
        },
    ],
}


class Fixture:
    origin = "https://lab.invalid"

    def __init__(self):
        self.org = "org1"
        self.inventory: dict = {"projects": [], "assignments": [], "canManage": True}
        self.apps = {}
        self.dbs = {}
        self.writes = []
        self.repo_connected = True
        self.fail = False
        self.extra_warning = False
        self.unpublished = False
        self.revision = SHA
        self.exists = True
        self.calls = []

    def get(self, path, /, **query):
        self.calls.append((path, query))
        if path == "/organizations":
            return {"organizations": [{"slug": "example", "id": self.org}]}
        if path == "/application-projects":
            return self.inventory
        if path == "/github/installations":
            return {
                "installations": [
                    {
                        "id": 91,
                        "granted": self.repo_connected,
                        "accountLogin": "example",
                    }
                ]
            }
        if path == "/github/repos":
            return {
                "repos": [{"fullName": "example/api", "installationId": "91"}],
                "hasMore": False,
            }
        if path == "/gitlab/repos":
            if query["page"] == 1:
                return {
                    "repos": [{"id": 88, "fullName": "team/other/site"}],
                    "hasMore": True,
                }
            return {"repos": [{"id": 89, "fullName": "team/group/site"}]}
        if path.startswith(("/github/repos/", "/gitlab/repos/")):
            assert path.rsplit("/", 1)[0] in (
                "/github/repos/example/api",
                "/gitlab/repos/team/group/site",
            )
            if path.endswith("/branches"):
                return {"branches": [{"name": "main", "commitSha": self.revision}]}
            if path.endswith("/deployment-targets"):
                return {
                    "targets": [
                        {"rootDir": r}
                        for r in (
                            ["apps/pro", "apps/web"]
                            if path.startswith("/gitlab")
                            else ["."]
                        )
                    ]
                }
            if path.endswith("/file-exists"):
                return {
                    "exists": self.exists
                    and query["path"] in ("apps/web/Dockerfile", "docker/Dockerfile")
                }
        if path == "/apps":
            return {"apps": [row["app"] for row in self.apps.values()]}
        if path == "/databases":
            return list(self.dbs.values())
        if path.startswith("/databases/"):
            return self.dbs[path.split("/")[2]]
        if path.endswith("/runtime"):
            return {
                "replicas": 1,
                "swarmServiceName": "internal-" + path.split("/")[2],
                "tasks": [
                    {
                        "slot": 1,
                        "containerId": "c",
                        "running": True,
                        "desiredState": "running",
                        "healthStatus": "healthy",
                        "matchesServiceSpec": not self.unpublished,
                    }
                ],
            }
        if path.startswith("/apps/"):
            return self.apps[path.split("/")[2]]
        raise AssertionError(path)

    def post(self, path, body, **query):
        self.writes.append((path, body))
        if path == "/application-projects":
            row = {"name": body["name"], "id": "project1", "environments": []}
            self.inventory["projects"].append(row)
            return {"project": row}
        if path == "/application-projects/project1/environments":
            env = {"name": body["name"], "id": "env1"}
            self.inventory["projects"][0]["environments"].append(env)
            return {"environment": env}
        if path.endswith("/deploy"):
            build = self.apps[path.split("/")[2]]["builds"][0]
            build.update(
                {"id": "build-next", "status": "succeeded", "commitSha": self.revision}
            )
            return {"buildId": "build-next", "ok": True}
        name = body["name"]
        assert body["organizationId"] == self.org
        self.inventory["assignments"].append(
            {
                "id": name,
                "projectId": body["applicationProjectId"],
                "environmentId": body.get("applicationEnvironmentId"),
                "type": "database" if path == "/databases" else "app",
            }
        )
        if path == "/databases":
            self.dbs[name] = {
                "id": name,
                "organization_id": self.org,
                "exposure_mode": "internal",
                "public_enabled": False,
                "name": name,
                "kind": body["kind"],
                "plan": body["plan"],
                "status": "running",
                "health_status": "healthy",
                "linked_apps": [],
            }
            return {"id": name}
        if path == "/apps":
            if "initialDatabaseLink" in body:
                selected = body["initialDatabaseLink"]
                self.dbs[selected["databaseId"]]["linked_apps"].append(
                    {"app_id": name, "env_prefix": selected["envPrefix"]}
                )
            row = {
                k: v
                for k, v in body.items()
                if k not in ("initialSecrets", "initialDatabaseLink")
            }
            row.update(
                {
                    "id": name,
                    "status": "running",
                    "currentCommitSha": self.revision,
                    "domain": name + ".invalid",
                    "routing": {"status": "ready"},
                }
            )
            self.apps[name] = {
                "app": row,
                "builds": [
                    {
                        "id": "build0",
                        "status": "failed" if self.fail else "succeeded",
                        "postDeployError": "hook" if self.extra_warning else None,
                        "commitSha": self.revision,
                    }
                ],
            }
            return {"app": row}
        raise AssertionError(path)


class ProjectCliTests(unittest.TestCase):
    def setUp(self):
        self.doc = copy.deepcopy(SPEC)
        self.api = Fixture()
        self.output = io.StringIO()
        self.enterContext(contextlib.redirect_stdout(self.output))

    def run_cli(self, mode="apply", name=None):
        check(self.doc)
        return cli.execute(self.api, self.doc, mode, timeout=0, selected_app=name)

    def test_plan_is_read_only(self):
        self.run_cli("plan")
        self.assertEqual(self.api.writes, [])
        self.assertIn(
            (
                "/gitlab/repos/team/group/site/file-exists",
                {"path": "apps/web/Dockerfile", "ref": "main"},
            ),
            self.api.calls,
        )

    def test_private_grant_required_before_writes(self):
        self.api.repo_connected = False
        with self.assertRaises(Problem):
            self.run_cli()
        self.assertFalse(self.api.writes)

    def test_both_providers_shared_context_and_resume(self):
        self.run_cli()
        first = list(self.api.writes)
        pg, api, web = [b for p, b in first[-3:]]
        self.assertEqual((pg["exposureMode"], pg["publicEnabled"]), ("internal", False))
        self.assertEqual(api["installationId"], "91")
        self.assertEqual(api["buildMethod"], "dockerfile")
        self.assertEqual(web["buildMethod"], "dockerfile")
        self.assertEqual(
            api["initialDatabaseLink"], {"databaseId": "pg", "envPrefix": "DATABASE"}
        )
        self.assertEqual(web["gitlabProjectId"], 89)
        self.assertEqual(
            (web["rootDir"], web["dockerfilePath"]), (".", "apps/web/Dockerfile")
        )
        self.assertEqual(web["initialSecrets"][0]["value"], "http://internal-api:8000")
        self.assertEqual(web["initialSecrets"][1]["phase"], "build")
        self.assertNotIn(api["initialSecrets"][0]["value"], self.output.getvalue())
        self.run_cli()
        self.run_cli("status")
        self.assertEqual(self.api.writes, first)
        self.run_cli("redeploy", "web")
        self.assertEqual(
            [path for path, b in self.api.writes[len(first) :]], ["/apps/web/deploy"]
        )

    def test_wrong_ref_and_missing_file_never_create_anything(self):
        self.doc["apps"][1]["revision"] = "a" * 40
        with self.assertRaises(Problem):
            self.run_cli()
        del self.doc["apps"][1]["revision"]
        self.api.exists = False
        with self.assertRaises(Problem):
            self.run_cli()
        self.assertFalse(self.api.writes)

    def test_deploy_one_before_the_other_services_exist(self):
        frontend = self.doc["apps"].pop()
        self.run_cli()
        self.doc["apps"].append(frontend)
        self.run_cli("redeploy", "api")
        self.assertEqual(self.api.writes[-1][0], "/apps/api/deploy")
        self.assertNotIn("web", self.api.apps)

    def test_unsafe_config(self):
        for k, v in (
            ("context", ".."),
            ("target", "apps/pro"),
            ("port", 0),
            ("dockerfile", "/tmp/Dockerfile"),
            ("variables", {"API_SECRET": {"value": "not-allowed"}}),
            ("variables", {"KEY": {"fromEnv": "PLOYDOK_TOKEN"}}),
            ("variables", {"MY_VAR": {"service": "future"}}),
            ("variables", {"INPUT": {"generate": True, "phase": "build"}}),
        ):
            d = copy.deepcopy(self.doc)
            d["apps"][1][k] = v
            with self.assertRaises(Problem):
                check(d)
        with self.assertRaises(Problem):
            json.loads('{"a":1,"a":2}', object_pairs_hook=exact_keys)

    def test_private_only_database(self):
        self.run_cli()
        self.api.dbs["pg"]["public_enabled"] = True
        with self.assertRaises(Problem):
            self.run_cli()

    def test_environment_collision(self):
        self.run_cli()
        self.doc["environment"] = "Production"
        actions = len(self.api.writes)
        with self.assertRaises(Problem):
            self.run_cli()
        self.assertEqual(len(self.api.writes), actions)

    def test_different_deployed_service_is_not_overwritten(self):
        self.run_cli()
        self.api.apps["web"]["app"]["dockerfilePath"] = "apps/pro/Dockerfile"
        with self.assertRaises(Problem):
            self.run_cli("redeploy", "web")
        self.assertNotIn("/apps/web/deploy", [p for p, b in self.api.writes])

    def test_failure_does_not_launch_dependent(self):
        for flag in ("fail", "extra_warning", "unpublished"):
            self.api = Fixture()
            setattr(self.api, flag, True)
            with self.assertRaises(Problem):
                self.run_cli()
            self.assertNotIn("web", self.api.apps)

    def test_missing_input_before_writes(self):
        self.doc["apps"][1]["variables"]["AUTH_SECRET"] = {"fromEnv": "PDK_INPUT_QA"}
        with patch.dict(os.environ, {}, clear=True), self.assertRaises(Problem):
            self.run_cli()
        self.assertFalse(self.api.writes)

    def test_http_and_redirect_protection(self):
        for bad in (
            "http://lab.invalid",
            "https://name:pw@server.invalid",
            "https://server.invalid/path",
            "https://server.invalid?next=https://other",
        ):
            with self.assertRaises(Problem):
                cli.base_url(bad)
        self.assertEqual(
            cli.base_url("http://dashboard.localhost:4000").hostname,
            "dashboard.localhost",
        )
        with patch("http.client.HTTPSConnection") as ctor:
            res = ctor.return_value.getresponse.return_value
            res.read.return_value = b'{"detail":"sensitive input"}'
            res.status = 302
            with self.assertRaises(Problem) as ex:
                cli.Api("https://lab.invalid", "example", None).get("/me")
            self.assertNotIn("sensitive input", str(ex.exception))
            self.assertEqual(ctor.return_value.request.call_count, 1)

    def test_writes_use_the_server_csrf_pair_once(self):
        with patch("http.client.HTTPSConnection") as ctor:
            res = ctor.return_value.getresponse.return_value
            res.status = 200
            res.getheader.return_value = "csrf=temporaryProof; Path=/; Secure"
            res.read.side_effect = [b'{"token":"temporaryProof"}', b"{}", b"{}"]
            api = cli.Api("https://lab.invalid", "example", None)
            api.post("/apps/a/deploy", {})
            api.post("/apps/b/deploy", {})
            calls = ctor.return_value.request.call_args_list
            self.assertEqual(
                [x.args[:2] for x in calls],
                [
                    ("GET", "/api/auth/csrf"),
                    ("POST", "/api/apps/a/deploy"),
                    ("POST", "/api/apps/b/deploy"),
                ],
            )
            for item in calls[1:]:
                self.assertEqual(
                    item.kwargs["headers"]["Cookie"], "csrf=temporaryProof"
                )
                self.assertEqual(
                    item.kwargs["headers"]["X-CSRF-Token"], "temporaryProof"
                )

    def test_bad_csrf_pair_prevents_mutation(self):
        with patch("http.client.HTTPSConnection") as ctor:
            res = ctor.return_value.getresponse.return_value
            res.status = 200
            res.getheader.return_value = "csrf=notTheSame; Path=/"
            res.read.return_value = b'{"token":"temporaryProof"}'
            with self.assertRaises(Problem):
                cli.Api("https://lab.invalid", "example", None).post("/apps", {})
            self.assertEqual(ctor.return_value.request.call_count, 1)
            self.assertEqual(ctor.return_value.request.call_args.args[0], "GET")

    def test_token_stdin(self):
        read, write = os.pipe()
        with os.fdopen(write, "w") as out:
            out.write("plk_live_" + "a" * 32 + "\n")
        try:
            self.assertEqual(cli.read_credential(read), "plk_live_" + "a" * 32)
        finally:
            os.close(read)


if __name__ == "__main__":
    unittest.main()
