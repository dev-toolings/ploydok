#!/usr/bin/env python3
"""Ploydok application operations over the existing REST API."""

from __future__ import annotations

import argparse
import getpass
import hashlib
import http.client
import json
import os
import re
import secrets
import ssl
import sys
import time
from http.cookies import SimpleCookie
from pathlib import Path, PurePosixPath
from urllib.parse import quote, urlencode, urlsplit

from project_spec import Problem, load_spec, need

VERSION = "1.0.0"


def emit(event: str, **fields):
    print(json.dumps({"event": event, **fields}, ensure_ascii=False), flush=True)


def one(items, field, value):
    matches = [i for i in items if i.get(field) == value]
    need(
        len(matches) <= 1,
        "Ambiguous resource. Use an exact name in the target workspace.",
    )
    return matches[0] if matches else None


def rid(item):
    value = item.get("id")
    need(
        isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9_-]+", value),
        "Missing resource ID",
    )
    return value


def base_url(value):
    p = urlsplit(value)
    need(
        p.hostname
        and not p.username
        and not p.password
        and not p.query
        and not p.fragment
        and p.path in ("", "/", "/api", "/api/"),
        "Set the server origin, with no credentials or query string",
    )
    local = p.hostname in ("localhost", "127.0.0.1", "::1") or (
        p.hostname or ""
    ).endswith(".localhost")
    need(
        p.scheme == "https" or (p.scheme == "http" and local),
        "Use HTTPS, or HTTP on loopback only",
    )
    return p


class Api:
    def __init__(self, url, token, ca):
        self.base = base_url(url)
        self.origin = self.base.scheme + "://" + self.base.netloc
        self.tls = (
            ssl.create_default_context(cafile=ca)
            if self.base.scheme == "https"
            else None
        )
        need(
            token and not any(c.isspace() for c in token),
            "Missing or invalid API token",
        )
        self.token = token
        self.csrf: str = ""

    def request(self, method, path, body=None, query=None):
        need(
            path.startswith("/")
            and not path.startswith("//")
            and not re.search(r"[?#\r\n]", path),
            "Invalid API path",
        )
        addr = "/api" + path + ("?" + urlencode(query) if query else "")
        proof = {}
        if method != "GET":
            if not self.csrf:
                self.get("/auth/csrf")
            need(self.csrf, "Missing anti-forgery proof")
            proof = {"Cookie": "csrf=" + self.csrf, "X-CSRF-Token": self.csrf}
        data = json.dumps(body).encode() if body is not None else None
        client = (
            http.client.HTTPSConnection(
                self.base.hostname, self.base.port, timeout=45, context=self.tls
            )
            if self.tls
            else http.client.HTTPConnection(
                self.base.hostname, self.base.port, timeout=45
            )
        )
        try:
            client.request(
                method,
                addr,
                body=data,
                headers={
                    "Authorization": "Bearer " + self.token,
                    **proof,
                    "Origin": self.origin,
                    "Accept": "application/json",
                    "Content-Type": "application/json",
                    "User-Agent": "ploydok-project/" + VERSION,
                },
            )
            res = client.getresponse()
            raw = res.read(4194305)
            need(len(raw) <= 4194304, "API response too large")
            if res.status == 401:
                raise Problem(
                    "Authentication required. Check the Ploydok REST token and its expiry."
                )
            if res.status == 403:
                if b"CSRF_MISMATCH" in raw:
                    raise Problem(
                        "Anti-forgery proof refused. Verify the configured proxy."
                    )
                if b"SECOND_FACTOR_REQUIRED" in raw:
                    raise Problem(
                        "Set up the required second factor in the Ploydok dashboard."
                    )
                raise Problem(
                    "Access denied. Confirm roles, scopes and workspace grants in the dashboard."
                )
            if res.status == 412:
                raise Problem(
                    "Provider connection is incomplete. Finish consent in the browser."
                )
            if res.status // 100 != 2:
                hint = " Check state before resubmitting." if method != "GET" else ""
                raise Problem(
                    f"API returned HTTP {res.status} for {method} {path.split('/')[1]}.{hint}"
                )
            result = json.loads(raw) if raw else {}
            if path == "/auth/csrf":
                cookie = SimpleCookie(res.getheader("Set-Cookie", ""))
                candidate = result.get("token")
                if not (
                    isinstance(candidate, str)
                    and re.fullmatch(r"[a-zA-Z0-9_-]+", candidate)
                    and "csrf" in cookie
                    and cookie["csrf"].value == candidate
                ):
                    raise Problem("Inconsistent Ploydok anti-forgery proof")
                self.csrf = candidate
            return result
        except (OSError, http.client.HTTPException, ValueError) as exc:
            hint = (
                " Reconcile existing resources before retrying."
                if method != "GET"
                else ""
            )
            raise Problem("Connection, certificate or response error." + hint) from exc
        finally:
            client.close()

    def get(self, path, /, **query):
        return self.request("GET", path, query=query)

    def post(self, path, body, **query):
        return self.request("POST", path, body, query)


def provider_target(api, org, app):
    provider = app["provider"]
    repo = app["repo"]
    branch = app["branch"]
    root = "/" + provider
    scope = {"organizationId": org} if provider == "github" else {}
    found = None
    for page in range(1, 101):
        listing = api.get(root + "/repos", **scope, page=page, per_page=50, search=repo)
        need(
            not listing.get("needsInstall") and not listing.get("needsConnect"),
            "Finish provider setup or repository sync in Ploydok before deploying",
        )
        found = one(listing["repos"], "fullName", repo)
        if found or not listing.get("hasMore"):
            break
    need(
        found,
        "Requested repository is unavailable. Check the exact slug and the provider grant.",
    )
    if provider == "github":
        installation = str(found.get("installationId", ""))
        need(installation.isdigit(), "Missing GitHub installation")
        links = api.get("/github/installations", **scope)["installations"]
        granted = [
            i
            for i in links
            if str(i["id"]) == installation
            and i.get("granted")
            and not i.get("suspendedAt")
            and i.get("accountLogin", "").lower() == repo.split("/")[0].lower()
        ]
        need(
            len(granted) == 1,
            "No active owner grant for the GitHub installation in this workspace",
        )
        auth = {"installationId": installation}
    else:
        gid = found.get("id")
        need(type(gid) is int and gid > 0, "Invalid GitLab project ID")
        auth = {"gitlabProjectId": gid}
    project = root + "/repos/" + quote(repo, safe="/")
    branches = api.get(project + "/branches", **scope, search=branch)["branches"]
    selected = one(branches, "name", branch)
    need(selected, "The exact branch is unavailable")
    sha = selected["commitSha"]
    need(re.fullmatch(r"[0-9a-f]{40}", sha), "Provider did not return a full commit")
    need(
        app.get("revision", sha) == sha,
        "Branch moved since the selected revision. No deployment requested.",
    )
    candidates = api.get(project + "/deployment-targets", **scope, ref=branch)[
        "targets"
    ]
    roots = [t["rootDir"] for t in candidates]
    target = app["target"]
    file = str(PurePosixPath(app["context"]) / app["dockerfile"])
    need(
        target in roots or target == "." or file == target + "/Dockerfile",
        "Unknown service target. Check detected directories and Dockerfile.",
    )
    need(
        api.get(project + "/file-exists", **scope, path=file, ref=branch).get("exists")
        is True,
        "Selected Dockerfile is absent from the requested branch",
    )
    emit(
        "source",
        name=app["name"],
        provider=provider,
        repo=repo,
        branch=branch,
        commit=sha,
        target=target,
        context=app["context"],
        file=file,
        targets=roots,
    )
    return sha, auth


def variables(app, services):
    data = []
    for key, spec in app.get("variables", {}).items():
        if "fromEnv" in spec:
            val = os.environ.get(spec["fromEnv"], "")
            need(val, "Missing environment input for " + key)
        elif "service" in spec:
            val = services.get(spec["service"])
            need(val, "Unresolved internal dependency for " + key)
        elif "generate" in spec:
            val = secrets.token_urlsafe(36)
        else:
            val = spec["value"]
        need(len(val) <= 16384, "Variable too large")
        data.append(
            {
                "key": key,
                "value": val,
                "phase": spec.get("phase", "runtime"),
                "scope": "shared",
            }
        )
    return data


def stable_key(scope, kind, name):
    text = json.dumps([scope, kind, name], sort_keys=True)
    return "pdk-project:" + hashlib.sha256(text.encode()).hexdigest()


def wait_for(probe, limit):
    until = time.monotonic() + limit
    while True:
        ready = probe()
        if ready:
            return ready
        if time.monotonic() >= until:
            raise Problem(
                "Observation timed out. Use status to check the original deployment before retrying."
            )
        time.sleep(2)


def existing_scope(inventory, resource, kind, scope):
    links = [
        a
        for a in inventory["assignments"]
        if a["type"] == kind and a["id"] == rid(resource)
    ]
    need(
        len(links) == 1
        and links[0]["projectId"] == scope.get("applicationProjectId")
        and links[0].get("environmentId") == scope.get("applicationEnvironmentId"),
        "Resource name is used outside the selected project or environment",
    )


def healthy_database(db, config, org):
    need(
        db["organization_id"] == org
        and db["name"] == config["name"]
        and db["kind"] == config["kind"]
        and db["plan"] == config.get("plan", "small"),
        "Unexpected database type, plan, name or workspace",
    )
    need(
        db.get("exposure_mode") == "internal" and db.get("public_enabled") is False,
        "Refusing a non-private database",
    )
    need(
        db["status"] not in ("failed", "error", "stopped", "deleting"),
        "Database is unavailable",
    )
    return db.get("health_status") == "healthy" and db["status"] == "running"


def check_app(detail, config, org):
    if "domain" in config:
        need(
            detail.get("domain") == config["domain"],
            "Existing application hostname differs",
        )
    need(
        detail["organizationId"] == org and detail["name"] == config["name"],
        "Application identity mismatch",
    )
    expected = {
        "gitProvider": config["provider"],
        "repoFullName": config["repo"],
        "branch": config["branch"],
        "buildMethod": "dockerfile",
        "runtimePort": config["port"],
    }
    need(
        all(detail.get(k) == v for k, v in expected.items()),
        "Existing application has different source, method, or port. No changes made to it.",
    )
    need(
        (detail.get("rootDir") or ".") == config["context"]
        and (detail.get("dockerfilePath") or "Dockerfile") == config["dockerfile"],
        "Existing application has a different Docker context or Dockerfile",
    )
    need(
        (detail.get("healthcheck") or {}).get("path") == config["health"],
        "Existing application health path differs",
    )


def app_state(api, config, ident, org, sha, build_id=None):
    info = api.get("/apps/" + ident)
    app = info["app"]
    check_app(app, config, org)
    builds = info["builds"]
    if not builds:
        return None
    latest = builds[0]
    if build_id:
        latest = one(builds, "id", build_id)
        if not latest:
            return None
    need(
        latest["status"]
        not in ("failed", "succeeded_with_warning", "canceled", "cancelled")
        and not latest.get("postDeployError"),
        "Deployment failed, was cancelled or finished with a warning. Inspect its log in Ploydok.",
    )
    if latest["status"] != "succeeded" or app["status"] != "running":
        return None
    need(
        app.get("currentCommitSha") == sha and latest.get("commitSha") == sha,
        "Running commit differs from the requested provider revision",
    )
    runtime = api.get("/apps/" + ident + "/runtime")
    tasks = runtime.get("tasks", [])
    count = config.get("replicas", 1)
    if (
        runtime.get("replicas") != count
        or {t.get("slot") for t in tasks} != set(range(1, count + 1))
        or len({t.get("containerId") for t in tasks if t.get("containerId")}) != count
        or len(tasks) != count
        or not all(
            t.get("running")
            and t.get("desiredState") == "running"
            and t.get("healthStatus") == "healthy"
            and t.get("matchesServiceSpec")
            and not t.get("error")
            for t in tasks
        )
    ):
        return None
    service = runtime.get("swarmServiceName") or (app.get("runtime") or {}).get(
        "swarmServiceName"
    )
    need(
        service and re.fullmatch("[a-z0-9-]+", service),
        "No safe internal Swarm service address",
    )
    if (app.get("routing") or {}).get("status") != "ready":
        return None
    emit(
        "ready",
        name=config["name"],
        build=latest["id"],
        revision=sha,
        replicas=count,
        domain=app["domain"],
    )
    return f"http://{service}:{config['port']}"


def validate_assignment_index(api, org, doc, create):
    inventory = api.get("/application-projects", organizationId=org)
    if create:
        need(inventory["canManage"], "Workspace ownership required")
    project = one(inventory["projects"], "name", doc["project"])
    if not project and create:
        project = api.post(
            "/application-projects", {"organizationId": org, "name": doc["project"]}
        )["project"]
        emit("created", kind="project", id=rid(project))
    scope = {"organizationId": org}
    if project:
        scope["applicationProjectId"] = rid(project)
    if doc["environment"] != "Production":
        env = one((project or {}).get("environments", []), "name", doc["environment"])
        if not env and create:
            env = api.post(
                "/application-projects/" + rid(project) + "/environments",
                {"name": doc["environment"]},
                organizationId=org,
            )["environment"]
            emit("created", kind="environment", id=rid(env))
        if env:
            scope["applicationEnvironmentId"] = rid(env)
    return inventory, scope


def preflight(api, doc, mode):
    workspace = one(
        api.get("/organizations")["organizations"], "slug", doc["workspace"]
    )
    if not workspace:
        need(
            mode == "setup",
            "Workspace not found. Use setup to prepare a new isolated workspace.",
        )
        workspace = api.post("/organizations", {"name": doc["workspace"]})[
            "organization"
        ]
        need(
            workspace["slug"] == doc["workspace"],
            "Unexpected slug. Check the workspace in the dashboard.",
        )
    oid = rid(workspace)
    if mode == "setup":
        for provider in sorted({app["provider"] for app in doc["apps"]}):
            path = (
                "/orgs/" + doc["workspace"] + "/settings/github"
                if provider == "github"
                else "/settings/git-providers/gitlab"
            )
            emit(
                "consent",
                provider=provider,
                workspace=doc["workspace"],
                url=api.origin + path,
            )
        return None
    inventory, scope = validate_assignment_index(api, oid, doc, False)
    apps = api.get("/apps", organizationId=oid)["apps"]
    dbs = api.get("/databases", organizationId=oid) if doc.get("databases") else []
    selected = {}
    for kind, configs, live in (
        ("database", doc.get("databases", []), dbs),
        ("app", doc["apps"], apps),
    ):
        for config in configs:
            name = config["name"]
            item = one(live, "name", name)
            selected[name] = item
            if item:
                need(
                    "applicationProjectId" in scope
                    and (
                        doc["environment"] == "Production"
                        or "applicationEnvironmentId" in scope
                    ),
                    "Project or environment mismatch",
                )
                existing_scope(inventory, item, kind, scope)
                if kind == "app":
                    check_app(api.get("/apps/" + rid(item))["app"], config, oid)
                else:
                    healthy_database(item, config, oid)
            elif mode in ("status", "redeploy"):
                raise Problem("Expected resource is missing: " + name)
            emit("resource", name=name, kind=kind, action="reuse" if item else "create")
    sources = {}
    for app in doc["apps"]:
        name = app["name"]
        if mode in ("apply", "plan") and not selected[name]:
            if "domain" in app:
                check = api.get("/apps/domain-preview", domain=app["domain"])
                need(
                    check.get("available")
                    and check["normalizedHostname"] == app["domain"]
                    and check["dns"]["status"] == "valid",
                    "Domain unavailable or DNS does not point to this server",
                )
            for spec in app.get("variables", {}).values():
                if "fromEnv" in spec:
                    need(
                        os.environ.get(spec["fromEnv"]),
                        "Missing runtime input for " + name,
                    )
        sha, auth = provider_target(api, oid, app)
        sources[name] = (sha, auth)
    return oid, scope, selected, sources


def request_app(config, scope, auth, bindings, services):
    payload = {
        **scope,
        **auth,
        "gitProvider": config["provider"],
        "repoFullName": config["repo"],
        "branch": config["branch"],
        "buildMethod": "dockerfile",
        "rootDir": config["context"],
        "dockerfilePath": config["dockerfile"],
        "name": config["name"],
        "runtimePort": config["port"],
        "plan": config.get("plan", "small"),
        "healthcheck": {"path": config["health"], "port": config["port"]},
        "initialSecrets": variables(config, services),
        "idempotencyKey": stable_key(scope, "app", config["name"]),
    }
    if "database" in config:
        payload["initialDatabaseLink"] = {
            "databaseId": bindings[config["database"]],
            "envPrefix": config.get("prefix", "DATABASE"),
        }
    for field in ("watchPaths", "domain"):
        if field in config:
            payload[field] = config[field]
    runtime = {k: config[k] for k in ("replicas", "stopGracePeriodS") if k in config}
    if runtime:
        payload["runtime"] = runtime
    return payload


def execute(api, doc: dict, mode, timeout=900, selected_app=None):
    if mode == "redeploy":
        chosen = one(doc["apps"], "name", selected_app)
        need(chosen, "Select exactly one declared application")
        doc = {
            **doc,
            "apps": [chosen],
            "databases": [
                db
                for db in doc.get("databases", [])
                if db["name"] == chosen.get("database")
            ],
        }
    checked = preflight(api, doc, mode)
    if not checked:
        return
    oid, scope, items, sources = checked
    if mode == "plan":
        emit(
            "plan",
            workspace=doc["workspace"],
            project=doc["project"],
            environment=doc["environment"],
            changes=False,
        )
        return
    if mode == "apply":
        _, scope = validate_assignment_index(api, oid, doc, True)
    check_only = mode == "status"
    db_ids = {}
    urls = {}
    for spec in doc.get("databases", []):
        name = spec["name"]
        entry = items[name]
        if not entry:
            entry = api.post(
                "/databases",
                {
                    **scope,
                    "name": name,
                    "kind": spec["kind"],
                    "plan": spec.get("plan", "small"),
                    "exposureMode": "internal",
                    "publicEnabled": False,
                    "idempotencyKey": stable_key(scope, "database", name),
                },
            )
        db_ids[name] = rid(entry)

        def db_probe(ident=db_ids[name], config=spec):
            return healthy_database(api.get("/databases/" + ident), config, oid)

        if check_only:
            need(db_probe(), "Database not ready: " + name)
        else:
            wait_for(db_probe, timeout)
        emit("ready", kind="database", name=name, exposure="internal")
    for config in doc["apps"]:
        name = config["name"]
        sha, auth = sources[name]
        app = items[name]
        build_id = None
        if not app:
            need(mode == "apply", "Expected application missing")
            app = api.post("/apps", request_app(config, scope, auth, db_ids, urls))[
                "app"
            ]
            emit("created", kind="application", name=name, id=rid(app))
        elif mode == "redeploy":
            details = api.get("/apps/" + rid(app))
            last = details.get("builds", [])
            need(
                last
                and last[0]["status"]
                in ("failed", "cancelled", "succeeded", "succeeded_with_warning"),
                "Deployment active or state unknown. Use status.",
            )
            started = api.post("/apps/" + rid(app) + "/deploy", {})
            build_id = started["buildId"]
            emit("requested", name=name, build=build_id)

        app_id = rid(app)

        def probe(config=config, ident=app_id, sha=sha, requested=build_id):
            return app_state(api, config, ident, oid, sha, requested)

        if check_only:
            addr = probe()
            need(addr, "Not ready: " + name)
        else:
            addr = wait_for(probe, timeout)
        urls[name] = addr
        if "database" in config:
            db = api.get("/databases/" + db_ids[config["database"]])
            need(
                any(
                    r["app_id"] == rid(app)
                    and r["env_prefix"] == config.get("prefix", "DATABASE")
                    for r in db["linked_apps"]
                ),
                "Database link differs. Inspect the application before changing it.",
            )
    final_inventory, final_scope = validate_assignment_index(api, oid, doc, False)
    need(final_scope == scope, "The project or environment changed")
    if mode != "redeploy":
        for name, ident in db_ids.items():
            existing_scope(final_inventory, {"id": ident}, "database", scope)
        for config in doc["apps"]:
            found = one(
                api.get("/apps", organizationId=oid)["apps"], "name", config["name"]
            )
            need(found, "Missing application after the deployment")
            existing_scope(final_inventory, found, "app", scope)
    path = "/orgs/" + doc["workspace"] + "/projects/" + scope["applicationProjectId"]
    if scope.get("applicationEnvironmentId"):
        path += "?" + urlencode({"environmentId": scope["applicationEnvironmentId"]})
    emit("complete", url=api.origin + path, applications=len(urls))


def read_credential(fd):
    if fd is not None:
        need(fd >= 0, "Missing token file descriptor")
        with os.fdopen(os.dup(fd), "r") as f:
            value = f.readline(512).strip()
    else:
        value = os.environ.get("PLOYDOK_TOKEN", "")
        if not value:
            need(
                sys.stdin.isatty(),
                "Use the PLOYDOK_TOKEN process environment or --token-fd",
            )
            value = getpass.getpass("Temporary Ploydok REST token: ")
    need(
        re.fullmatch(r"(?:plk_live_|ploy_)[A-Za-z0-9_-]{20,250}", value),
        "Expected a Ploydok REST token",
    )
    return value


def main():
    parser = argparse.ArgumentParser(
        prog="ploydok-project",
        description="Operate an explicit Ploydok project using GitHub or GitLab.",
    )
    parser.add_argument("--version", action="version", version=VERSION)
    parser.add_argument(
        "command", choices=("validate", "setup", "plan", "apply", "status", "redeploy")
    )
    parser.add_argument("file", type=Path, help="Local JSON project description")
    parser.add_argument(
        "--url",
        default=os.getenv("PLOYDOK_URL"),
        help="Trusted Ploydok URL (not a repository URL)",
    )
    parser.add_argument(
        "--ca", type=Path, help="Private CA certificate for your Ploydok server"
    )
    parser.add_argument(
        "--token-fd",
        type=int,
        help="Read the temporary token from this descriptor instead of the environment or hidden prompt",
    )
    parser.add_argument(
        "--timeout",
        type=int,
        default=900,
        help="Maximum observation time per resource in seconds",
    )
    parser.add_argument(
        "--app", help="Application name for the explicit redeploy operation only"
    )
    args = parser.parse_args()
    try:
        doc = load_spec(args.file)
        need(
            (args.command == "redeploy") == bool(args.app),
            "Use --app only with redeploy, and always specify it there.",
        )
        need(1 <= args.timeout <= 7200, "Use a timeout from 1 to 7200 seconds")
        if args.command == "validate":
            emit(
                "valid",
                apps=[a["name"] for a in doc["apps"]],
                workspace=doc["workspace"],
            )
            return 0
        need(args.url, "Set the trusted Ploydok server with --url")
        base_url(args.url)
        api = Api(args.url, read_credential(args.token_fd), args.ca)
        execute(api, doc, args.command, args.timeout, args.app)
        return 0
    except Problem as exc:
        print("Ploydok: " + str(exc), file=sys.stderr)
        return 2
    except (OSError, ValueError, TypeError, KeyError, AttributeError, IndexError):
        print(
            "Ploydok: invalid configuration, credentials or unexpected API contract. Check state before retrying.",
            file=sys.stderr,
        )
        return 2
    except KeyboardInterrupt:
        print(
            "Monitoring stopped. Server operations may continue. Run status.",
            file=sys.stderr,
        )
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
