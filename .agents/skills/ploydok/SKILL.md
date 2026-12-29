---
name: ploydok
description: Use when connecting GitHub Apps or GitLab OAuth to Ploydok, deploying selected services from a repository or monorepo, provisioning isolated application environments, verifying the running revision, or repeating a Ploydok deployment with the ploydok-project CLI.
---

# Ploydok

Goal: deliver the requested services in one run, from access checks to verified responses. Preserve the user's provider, branch, environment and service selection. Use the existing Ploydok API and the requested browser for interactive consent.

## Start with the target

Get the exact Ploydok origin, workspace, project, environment, provider, repository, branch and service. Inspect the repository at the intended commit. A successful provider connection does not identify a service. Check the source Dockerfile, COPY paths, runtime port, dependencies and readiness route. Do not copy production data or reuse production integrations in a lab.

A workspace owns the network. A project and environment group resources. Choose a separate workspace for an isolated test. Confirm which environment is displayed before every submission. The server installer, its version tags and its Ansible rollout are independent of project deployments.

## Access

1. Use the in-app browser by default. Keep the project visible. Reuse an existing installation only if the requested workspace has an active grant and the requested repository is actually listed. Follow [provider consent](references/providers.md) for missing access, SSO, a new installation or a different account.
2. Use a short-lived personal REST token with the approved scope. The token can act across accessible workspaces. Use the one-day CLI button on the Access tokens page when available. It is separate from the workspace-bound MCP token. Never print tokens, extract browser session cookies, put secrets in command arguments or write a credentials file. Accept the credential via a hidden prompt, a protected input descriptor, or an explicitly supplied process environment.
3. Human consent, owner proof and MFA remain provider steps. Do not fabricate votes, fetch a private key, import a general GitHub token, or increase access to clear an error. Reuse explicit approvals within their scope. Stop on actual access denial and report the missing grant.

## One project file

Use [the CLI reference](references/cli.md) and [the example](references/project.json). Run `./scripts/ploydok-project` from the Ploydok repository root. It uses Python 3.11+ and the standard library. Run it from this checkout even when the target application lives in another repository.

- `validate` is offline. `setup` creates a missing workspace only when explicitly requested and identifies the provider settings. `plan` is read-only. Check each repository's full name, installation or numeric GitLab project, branch SHA, context, Dockerfile, environment, and proposed creations before `apply`.
- With deployment authorization, `apply` provisions missing project resources in order and waits for each dependency. Existing resources must agree on source and scope. No automatic deletion or replacement. The first application POST already starts a build. On a timeout read current state before considering a second operation. An explicit `redeploy --app NAME` is the only command that restarts an existing deployment.
- Keep service selection separate from Docker context. For a workspace Dockerfile copying shared files use `target=apps/web`, `context=.` and `dockerfile=apps/web/Dockerfile` when the repository proves that layout. Never select a sibling just because it has a Dockerfile. For other structures derive all three fields from the actual repository.
- Link a database at creation when required. For additional connections use the app's Env page, Link database, select the exact private database, verify its prefix, then redeploy once. Prefer the managed link over reading credentials. Run only project-documented migrations on the verified isolated database. Check for additional schema steps such as queue transport setup. Only add an approved hook after verifying the command and its idempotence.
- Keep webhooks off unless explicitly requested. Test real pushes only on authorized repositories. Check that the delivered SHA is the one requested, even on a cache hit.

## Completion

Verify the build ID and SHA, running replicas, routing, DNS, a real user-facing request and the corresponding dependency response. A process health route can stay green while its database is unusable. Check readiness separately. Preserve secret-free evidence. If a build fails during a hook, inspect the live stream as well as the archive. Keep the previous healthy version running.

Revoke a test-only grant or token when agreed, confirm revocation, then drop in-memory credentials. Clear only test resources whose ownership you verified. Keep user-owned tabs and live services. Report the project URL, what was deployed, active SHAs, checks, failures and remaining manual steps.
