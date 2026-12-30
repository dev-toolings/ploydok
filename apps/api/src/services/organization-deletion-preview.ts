// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto"
import { sql } from "drizzle-orm"
import type { Db } from "@ploydok/db"
import { organizationDeletionKinds } from "@ploydok/shared"
import type {
  OrganizationDeletionKind,
  OrganizationDeletionPreview,
  OrganizationSummary,
} from "@ploydok/shared"

// One snapshot for both the owner-facing list and the confirmation. Never
// select values, connection strings, member details, webhook URLs or tokens.
export async function deletionPreview(
  db: Pick<Db, "execute">,
  organization: OrganizationSummary,
  actorId: string
): Promise<OrganizationDeletionPreview> {
  const orgId = organization.id
  const rows = await db.execute<{
    kind: OrganizationDeletionKind
    count: number
    names: string[]
    fingerprint: string
    busy: boolean
  }>(sql`
    WITH app AS (SELECT id, name, domain, status FROM apps WHERE project_id = ${orgId}),
    svc AS (SELECT id, name, domain, status, compose_raw LIKE '%volumes:%' AS has_volumes FROM services WHERE project_id = ${orgId}),
    store AS (SELECT id, name, kind, status, management_mode FROM databases WHERE project_id = ${orgId}),
    folder AS (SELECT id, name FROM application_projects WHERE org_id = ${orgId}),
    cf AS (SELECT id, label FROM cloudflare_connections WHERE org_id = ${orgId}),
    tunnel AS (SELECT id, name FROM cloudflare_tunnels WHERE connection_id IN (SELECT id FROM cf)),
    inventory(kind, resource, label, active) AS (
      SELECT 'apps', id, name, status IN ('building','restarting','deleting')
        OR EXISTS (SELECT 1 FROM app_deploy_leases l WHERE l.app_id=app.id AND l.lease_until>now()) FROM app
      UNION ALL SELECT 'services', id, name, status = 'pending' FROM svc
      UNION ALL SELECT CASE WHEN management_mode='external' THEN 'externalDatabases' ELSE 'databases' END,
        id, name || ' (' || kind || ')', status IN ('creating','starting') FROM store
      UNION ALL SELECT 'projects', id, name, false FROM folder
      UNION ALL SELECT 'environments', e.id, f.name || ' / ' || e.name, false
        FROM application_environments e JOIN folder f ON f.id=e.application_project_id
      UNION ALL SELECT 'volumes', v.id, a.name || ' / ' || v.name, false
        FROM app_volumes v JOIN app a ON a.id=v.app_id
      UNION ALL SELECT 'volumes', id, name, false FROM svc WHERE has_volumes
      UNION ALL SELECT 'domains', id, hostname, false FROM domains WHERE app_id IN (SELECT id FROM app)
      UNION ALL SELECT 'domains', id, domain, false FROM app
        WHERE domain IS NOT NULL AND NOT EXISTS (SELECT 1 FROM domains d WHERE d.app_id=app.id AND d.hostname=app.domain)
      UNION ALL SELECT 'domains', id, domain, false FROM svc WHERE domain IS NOT NULL
      UNION ALL SELECT 'previews', id, domain, status IN ('pending','building','tearing_down')
        FROM preview_deployments WHERE app_id IN (SELECT id FROM app) AND status <> 'torn_down'
      UNION ALL SELECT 'deployments', id, NULL, status IN ('pending','running') FROM builds WHERE app_id IN (SELECT id FROM app)
      UNION ALL SELECT 'variables', id, NULL, false FROM env_vars WHERE app_id IN (SELECT id FROM app)
      UNION ALL SELECT 'variables', id, NULL, false FROM project_env_vars WHERE project_id = ${orgId}
      UNION ALL SELECT 'variables', id, NULL, false FROM application_shared_variables WHERE application_project_id IN (SELECT id FROM folder)
      UNION ALL SELECT 'secrets', id, NULL, false FROM secrets
        WHERE project_id = ${orgId} OR app_id IN (SELECT id FROM app) OR linked_database_id IN (SELECT id FROM store)
      UNION ALL SELECT 'backups', id, NULL, status='running' FROM backups WHERE database_id IN (SELECT id FROM store)
      UNION ALL SELECT 'backups', id, NULL, status='running' FROM volume_backups WHERE app_id IN (SELECT id FROM app)
      UNION ALL SELECT 'destinations', id, name, false FROM storage_destinations WHERE org_id = ${orgId}
      UNION ALL SELECT 'memberships', id, NULL, false FROM memberships WHERE org_id = ${orgId} AND user_id <> ${actorId}
      UNION ALL SELECT 'invites', id, NULL, false FROM membership_invitations WHERE org_id = ${orgId} AND accepted_at IS NULL
      UNION ALL SELECT 'jobs', id, name, EXISTS (SELECT 1 FROM scheduled_job_runs r WHERE r.job_id=j.id AND r.status='running')
        FROM scheduled_jobs j WHERE org_id = ${orgId}
      UNION ALL SELECT 'webhooks', id, name, false FROM event_webhooks WHERE org_id = ${orgId}
      UNION ALL SELECT 'channels', id, name, false FROM notification_channels WHERE project_id = ${orgId}
      UNION ALL SELECT 'tokens', id, NULL, false FROM api_tokens WHERE org_id = ${orgId}
      UNION ALL SELECT 'integrations', installation_id, 'GitHub', false FROM org_github_installations WHERE org_id = ${orgId}
      UNION ALL SELECT 'integrations', id, 'SSO', false FROM sso_configs WHERE org_id = ${orgId}
      UNION ALL SELECT 'integrations', id, label, false FROM cf
      UNION ALL SELECT 'integrations', id, name, false FROM tunnel
      UNION ALL SELECT 'domains', hostname, hostname, false FROM cloudflare_tunnel_routes WHERE tunnel_id IN (SELECT id FROM tunnel)
    )
    SELECT kind, count(*)::int AS count,
      coalesce(json_agg(label ORDER BY label,resource) FILTER (WHERE label IS NOT NULL),'[]') AS names,
      encode(sha256(convert_to(json_agg(ARRAY[resource,label] ORDER BY resource,label)::text,'UTF8')), 'hex') AS fingerprint,
      bool_or(active) OR EXISTS (
        SELECT 1 FROM resource_creation_sagas
        WHERE project_id=${orgId} AND state IN ('initializing','provisioning','compensating')
      ) AS busy
    FROM inventory GROUP BY kind ORDER BY kind
  `)
  // Include stable IDs, even for count-only groups. Replacing an app with
  // another of the same name must invalidate a pending confirmation.
  const revision = createHash("sha256")
    .update(
      JSON.stringify([
        organization.id,
        organization.slug,
        organization.name,
        rows.map((row) => [row.kind, row.fingerprint]),
      ])
    )
    .digest("hex")
  const groups = organizationDeletionKinds.flatMap((kind) => {
    const row = rows.find((item) => item.kind === kind)
    return row ? [{ kind, names: row.names, count: row.count }] : []
  })
  return { organization, revision, groups, busy: rows.some((row) => row.busy) }
}
