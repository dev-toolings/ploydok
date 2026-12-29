"""Local, side-effect-free checks for a Ploydok deployment description."""

from __future__ import annotations

import json
import re
from pathlib import Path, PurePosixPath


class Problem(Exception):
    """Safe-to-print diagnostic. Do not include an API response or credential."""


def need(valid: object, message: str) -> None:
    if not valid:
        raise Problem(message)


def object_fields(value, required, optional=()):
    need(isinstance(value, dict), "Expected an object")
    missing = set(required) - value.keys()
    need(not missing, "Missing fields: " + ", ".join(sorted(missing)))
    need(
        not (value.keys() - set(required) - set(optional)),
        "Unexpected field. Check the manifest reference.",
    )


def exact_keys(pairs):
    obj = {}
    for key, value in pairs:
        need(key not in obj, "Duplicate JSON field")
        obj[key] = value
    return obj


def safe_name(value):
    need(
        isinstance(value, str) and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}", value),
        "Use a lowercase resource name or workspace slug",
    )


def safe_path(value, directory=False):
    if directory and value == ".":
        return
    need(
        isinstance(value, str)
        and 0 < len(value) <= 256
        and not value.startswith("/")
        and all(
            re.fullmatch(r"[a-zA-Z0-9_.@+-]+", p) and p not in (".", "..")
            for p in value.split("/")
        ),
        "Use a relative repository path without traversal",
    )


def load_spec(path: Path):
    try:
        doc = json.loads(path.read_text("utf-8"), object_pairs_hook=exact_keys)
    except (OSError, ValueError) as exc:
        raise Problem("Cannot read the JSON project file") from exc
    check(doc)
    return doc


def check(doc):
    object_fields(doc, ("workspace", "project", "environment", "apps"), ("databases",))
    safe_name(doc["workspace"])
    for k, n in (("project", 80), ("environment", 64)):
        s = doc[k]
        need(
            isinstance(s, str)
            and s.isprintable()
            and 0 < len(s) <= n
            and s.strip() == s,
            "Invalid " + k,
        )
    need(
        doc["environment"] == "Production"
        or doc["environment"].casefold() != "production",
        "Use the exact name Production for the implicit environment",
    )
    apps, dbs = doc["apps"], doc.get("databases", [])
    need(
        isinstance(apps, list) and apps and isinstance(dbs, list),
        "Specify a nonempty apps list and optional databases list",
    )
    created = set()
    databases = set()
    for db in dbs:
        object_fields(db, ("name", "kind"), ("plan",))
        safe_name(db["name"])
        need(db["name"] not in databases, "Duplicate database")
        need(
            db["kind"] in ("postgres", "redis")
            and db.get("plan", "small") in ("small", "medium", "large"),
            "Invalid managed database",
        )
        databases.add(db["name"])
    for app in apps:
        object_fields(
            app,
            (
                "name",
                "provider",
                "repo",
                "branch",
                "target",
                "context",
                "dockerfile",
                "port",
                "health",
            ),
            (
                "plan",
                "variables",
                "database",
                "prefix",
                "revision",
                "watchPaths",
                "domain",
                "replicas",
                "stopGracePeriodS",
            ),
        )
        name = app["name"]
        safe_name(name)
        need(name not in created and name not in databases, "Duplicate resource name")
        need(app["provider"] in ("github", "gitlab"), "Choose github or gitlab")
        safe_path(app["repo"])
        parts = app["repo"].split("/")
        need(
            len(parts) >= 2
            and (app["provider"] != "github" or len(parts) == 2)
            and all(re.fullmatch(r"[\w.-]+", p) for p in parts),
            "Use the provider's full repository name",
        )
        ref = app["branch"]
        need(
            isinstance(ref, str)
            and re.fullmatch(r"[\w][\w./+-]*", ref)
            and ".." not in ref
            and "//" not in ref
            and not ref.endswith("/"),
            "Specify an exact branch",
        )
        if "revision" in app:
            need(
                isinstance(app["revision"], str)
                and re.fullmatch(r"[a-f0-9]{40}", app["revision"]),
                "revision must be a full Git SHA",
            )
        for field in ("target", "context"):
            safe_path(app[field], True)
        safe_path(app["dockerfile"])
        target = PurePosixPath(app["target"])
        context = PurePosixPath(app["context"])
        file = context / app["dockerfile"]
        need(
            target.is_relative_to(context) and file.is_relative_to(target),
            "The chosen target must be inside the context and contain the selected Dockerfile",
        )
        need(
            isinstance(app["health"], str)
            and re.fullmatch(r"/[a-zA-Z0-9._/-]*", app["health"])
            and not app["health"].startswith("//"),
            "Invalid health path",
        )
        for key, lo, hi in (
            ("port", 1, 65535),
            ("replicas", 1, 10),
            ("stopGracePeriodS", 1, 300),
        ):
            if key in app:
                need(type(app[key]) is int and lo <= app[key] <= hi, "Invalid " + key)
        need(
            app.get("plan", "small") in ("nano", "small", "medium", "large"),
            "Unknown application plan",
        )
        if "database" in app:
            need(app["database"] in databases, "Unknown database link")
        if "prefix" in app:
            need(
                "database" in app
                and re.fullmatch(r"[A-Z][A-Z_0-9]{0,31}", app["prefix"]),
                "Invalid database prefix",
            )
        need(isinstance(app.get("watchPaths", []), list), "watchPaths must be a list")
        for p in app.get("watchPaths", []):
            safe_path(p.rstrip("/") if isinstance(p, str) else p)
        variables = app.get("variables", {})
        need(
            isinstance(variables, dict) and len(variables) <= 50, "Invalid variable map"
        )
        for k, entry in variables.items():
            need(re.fullmatch(r"[A-Z_][A-Z_0-9]{0,127}", k), "Invalid variable name")
            object_fields(
                entry, (), ("phase", "value", "fromEnv", "generate", "service")
            )
            choices = set(entry) - {"phase"}
            need(len(choices) == 1, "Choose exactly one source per variable")
            mode = next(iter(choices))
            val = entry[mode]
            phase = entry.get("phase", "runtime")
            need(phase in ("build", "runtime", "both"), "Invalid variable phase")
            if mode == "value":
                need(isinstance(val, str) and len(val) <= 16384, "Use string literals")
                need(
                    not re.search(
                        r"PASSWORD|CREDENTIAL|SECRET|TOKEN|API_KEY|PRIVATE_KEY", k
                    )
                    and not re.search(r"://[^/@\s]+@", val),
                    "Supply sensitive values through a named process variable",
                )
            if mode == "fromEnv":
                need(
                    phase == "runtime"
                    and isinstance(val, str)
                    and re.fullmatch(r"PDK_INPUT_[A-Z0-9_]+", val),
                    "Use an explicitly exported PDK_INPUT_* runtime input",
                )
            if mode == "generate":
                need(
                    phase == "runtime" and val is True,
                    "Random values must be runtime-only",
                )
            if mode == "service":
                need(
                    phase == "runtime" and val in created,
                    "An internal service must be declared earlier and used at runtime",
                )
            if "database" in app:
                need(
                    not k.startswith(app.get("prefix", "DATABASE") + "_"),
                    "Managed database keys cannot be overridden",
                )
        created.add(name)
        if "domain" in app:
            host = app["domain"]
            need(
                isinstance(host, str)
                and len(host) <= 253
                and "." in host
                and all(
                    re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
                    for label in host.split(".")
                ),
                "Supply a hostname without a scheme, port, path or credentials",
            )
