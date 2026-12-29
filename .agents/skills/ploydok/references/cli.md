# Ploydok project CLI

From the Ploydok repository root, use `./scripts/ploydok-project` to manage applications. The host command `ploydok` manages the installation and its upgrades. Python 3.11 or newer is sufficient. No global installation is required.

## Commands

Use the trusted Ploydok server origin, including its port. The bearer token goes to that server only. Use HTTPS with normal certificate validation, or supply `--ca /path/to/ca.crt` for a pinned private CA. Only loopback URLs may use plain HTTP. If the deployment URL is behind a temporary local relay, use the direct server with its CA for long runs.

```sh
./scripts/ploydok-project validate project.json
./scripts/ploydok-project setup project.json --url https://dashboard.example.org
./scripts/ploydok-project plan project.json --url https://dashboard.example.org
./scripts/ploydok-project apply project.json --url https://dashboard.example.org
./scripts/ploydok-project status project.json --url https://dashboard.example.org
./scripts/ploydok-project redeploy project.json --app catalog-api --url https://dashboard.example.org
```

- `validate` is offline. `setup` may create the workspace named by the slug and prints consent destinations. Omit it for an existing workspace. Provider ownership cannot be granted by an API token.
- `plan` verifies provider access and remote files without writes. `apply` checks all sources before provisioning a project, its environment, managed databases and applications. It waits in declaration order. It never mutates an existing application's source, variables or deployment settings. Treat an existing name with different routing, scope or source as a conflict. Reconcile deliberately in Ploydok.
- `status` checks the current branch head, latest successful build, active commit, DB links, routing and every requested Swarm task. A newer branch SHA is a mismatch. `redeploy` submits exactly one new build for an existing app and follows its returned ID. Do not retry a write with an unknown outcome.
- The API chooses the branch HEAD at build time. An optional full `revision` guards plan and post-deploy verification. It does not lock the remote branch. Default observation limit is 900 seconds per resource, configurable with `--timeout`. A timeout stops observation only. Exit 2 means the run did not meet its contract.
- Authentication accepts an interactive hidden prompt, a protected descriptor via `--token-fd`, or an already configured process environment `PLOYDOK_TOKEN`. Use a REST credential, never an MCP credential. The CLI keeps the CSRF cookie and header pair in memory. Do not shell-trace credentials. Delete a temporary token through API tokens and verify it can no longer read the workspace.
- The one-day CLI button issues applications read/write/deploy, services read/write and databases read/write. There is no global admin, secret-reading or storage permission. Permissions are scoped by the caller's memberships but can span multiple workspaces.

## Manifest

See [project.json](project.json) for a two-service example. Replace the illustrative repositories, names and probes. A local file is input, not authorization. Inspect it before using it. Host credentials do not belong in the manifest.

- Use the exact workspace slug, project name, and environment name. `Production` is Ploydok's implicit environment. A lab normally has its own named environment.
- Each service requires name, provider, repo, branch, target directory, Docker context, Dockerfile relative to that context, port and health path. The path must be relative to the repository. Shared package builds commonly keep context `.` and select a nested Dockerfile. Confirm the Dockerfile itself prunes the intended package. Root and Dockerfile are passed to Ploydok, the target acts as an additional local check.
- Optional fields include an explicit `domain` verified by Ploydok, `plan`, `watchPaths`, `replicas`, `stopGracePeriodS`, `revision`, and `variables`. An explicit domain can publish a route. Verify exposure against the user's request. If omitted, Ploydok generates its configured default hostname.
- Database entries support private, managed `postgres` or `redis`. An app can select one initial `database` by name with an optional `prefix`. Link any additional database through the workspace. Do not rotate or print connection details.
- Every variable has one source. `value` is for non-sensitive strings, with optional phase `runtime`, `build` or `both`. Use `fromEnv` with an explicitly exported variable named `PDK_INPUT_*` for a private runtime value. Use `generate: true` only for a new independent runtime secret. `service` references the internal HTTP address of an already ready app declared earlier and is runtime-only. A build may need a distinct reachable public configuration. Do not send sensitive values as build arguments.
- Include shared package paths and relevant lockfiles in watch paths. Ploydok controls automatic deployment, branch protection, statuses and previews. Review those settings separately when connecting a provider.
- The CLI verifies platform state. Check real DNS and at least one request through the frontend to its dependency. Inspect initialization commands if process health and actual application readiness disagree.
