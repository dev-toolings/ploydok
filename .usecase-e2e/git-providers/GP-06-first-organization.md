# GP-06 Connect an organization on a fresh instance

## Goal

Deploy a real repository with a private GitHub App owned by the organization, without registering a personal App or handling a private key.

## Prerequisites

Use the isolated staging instance on VM 235, an instance administrator and a GitHub organization owner. Confirm the test organization, repository and disposable registrations before resetting them. Record the Docker services, images, networks, volumes, local registry repositories and dedicated BuildKit usage.

## Steps

| # | Action | Expected result |
| --- | --- | --- |
| 1 | In GitHub organization settings, open Developer settings, then Registered GitHub Apps. Check ownership, visibility and homepage for each Ploydok test App. Remove only the confirmed private test registrations and clear their old local connections in Ploydok if present. | No stale registration remains for this test. Production, public and unrelated Apps are unchanged. |
| 2 | Open `/settings/git-providers/github` with no registered App. | Both `Connect my personal account` and `Connect a GitHub organization` are available. No key or secret field is visible. |
| 3 | Choose `Connect a GitHub organization`, enter `dev-toolings` and check the owner returned by GitHub. Click `Create the App for this organization`. | GitHub offers creation for `dev-toolings` directly. |
| 4 | Confirm the owner and create the App. | Ploydok displays the new private App with an Install action. No file download or manual credentials are required. |
| 5 | Verify the approved test permissions before installation. Click Install in Ploydok and select only `dev-toolings/ploydok` on GitHub. Complete the return and grant the installation to the test workspace if required. | The repository picker lists the authorized repository and its branches. |
| 6 | Deploy `main` from `scripts/deploy-shuttle/smoke-app` with Dockerfile, port 8080, automatic redeploy disabled and a non-secret build-only marker in `SMOKE_BUILD_TOKEN`. | The build resolves the expected commit and the public URL returns HTTP 200 with `ploydok-smoke` followed by the marker. |

## Side effects

Deleting a registration permanently revokes its installations and credentials. This reset is for the isolated end-to-end run only. Never delete existing Apps during normal installation.

## Cleanup

After each attempt, including failures, remove the test workload through Ploydok. Compare the Docker inventory with the baseline and remove only artifacts attributable to that attempt. Never prune shared builders, images, volumes or services. Keep the newly connected GitHub App available on the staging instance.
