# Provider identity and grants

Reuse the connected in-app browser. Use one workspace tab and one provider tab only when authorization requires a redirect. Do not copy browser cookies into the CLI. Keep authentication challenges inside the provider UI. Check the actual owner, account, instance and callback origin before approval. An expired challenge requires a fresh user action.

## GitHub

1. Open the desired workspace's Settings > GitHub. Verify the workspace slug and grant. Global Git providers and individual workspace installations are separate.
2. If a matching installation exists, check the selected repositories. A grant may require organization-owner proof through GitHub OAuth. Do not connect a broad old installation when the task authorizes a narrow one. Do not reset another installation.
3. For a new source go to Integrations > Git providers > GitHub > Connect a GitHub organization. Choose a private connection for a local instance without a public HTTPS receiver. Confirm the organization login. The manifest flow creates the GitHub App and returns its credentials directly to Ploydok. A callback error after creation calls for checking registration and credential status before another attempt.
4. Before installation, inspect the new registration under GitHub organization settings > Registered GitHub Apps > Permissions & events. For a read-only deployment remove Checks, Commit statuses, Deployments and Pull requests write permissions. Retain read access to Contents, Metadata and Members for the owner check. A local private connection should have no active webhook. Reload to verify. Never change an existing shared App to fit a test.
5. Start installation from the correct Ploydok workspace, choose the exact account and **Only select repositories**. Compare the final selected list with the request. Complete the owner consent. Confirm the grant in that workspace and the visible repository list. Disable posting PR statuses for a read-only App. Keep automatic deployment and tag triggers off for a manual lab.
6. Only a separate, authorized webhook test needs a public HTTPS endpoint. Confirm delivery and the exact head revision before attributing a build to a push. A manual deploy proves no webhook behavior.

## GitLab

1. Open Git providers > GitLab. Verify the GitLab origin and existing user connection. An instance without GitLab OAuth configuration needs its administrator to register the integration and its exact callback on that GitLab host. Do not replace credentials used by other users.
2. Complete the user OAuth flow on the intended account. The current Ploydok connector requests `api read_repository`. This is broader than a read-only repository grant. Check consent before authorizing. Never describe this as read-only. Cancel if the scope exceeds the request.
3. Check the project list after synchronization. An empty first response can mean a pending sync. An expired grant or a 412 requires reconnection through the dashboard. Use the exact full path including subgroups. The CLI resolves the numeric project ID and checks branch and Dockerfile separately.
4. For a manual test examine the project's actual webhook and status options before enabling automatic deployment. Never publish a private mirror to simplify access.

## Verification

Run the CLI plan after consent. It must name the exact service, repository, branch and commit. A successful account login or a provider listing alone does not prove deployment. The CLI uses the Ploydok token only against the designated server. GitHub App credentials and GitLab OAuth data stay under the platform's control.
