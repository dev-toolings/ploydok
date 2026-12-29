// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link, createFileRoute } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { Confirmation, Problem } from "../../../components/cloudflare/Controls"
import { OAuthClientForm } from "../../../components/cloudflare/OAuthClientForm"
import { Row, Section } from "../../../components/cloudflare/Section"
import { ShellPage } from "../../../components/layout/AppShell"
import { useMe } from "../../../lib/auth"
import {
  useCloudflareOAuthClient,
  useRemoveCloudflareOAuthClient,
} from "../../../lib/cloudflare"
import { createPageHead } from "../../../lib/page-metadata"

export const Route = createFileRoute("/_authed/settings/cloudflare")({
  head: createPageHead("cloudflareSettings"),
  // The workspace to return to once the instance is ready.
  validateSearch: (search: Record<string, unknown>): { org?: string } => {
    const org = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.exec(String(search.org ?? ""))?.[0]
    return org ? { org } : {}
  },
  component: CloudflareSettingsPage,
})

function CloudflareSettingsPage() {
  const { t } = useTranslation("cloudflare")
  const { org } = Route.useSearch()
  const navigate = Route.useNavigate()
  const { data: me } = useMe()
  const admin = me?.is_instance_admin === true
  const client = useCloudflareOAuthClient(admin)
  const remove = useRemoveCloudflareOAuthClient()
  const [editing, setEditing] = React.useState(false)
  const [confirm, setConfirm] = React.useState(false)
  const configured = client.data?.configured === true
  const saved = async () => {
    setEditing(false)
    if (org && !configured)
      await navigate({
        to: "/orgs/$orgSlug/cloudflare",
        params: { orgSlug: org },
      })
  }
  return (
    <ShellPage
      title={t("client.pageTitle")}
      actions={
        org && (
          <Button asChild size="sm" variant="outline">
            <Link to="/orgs/$orgSlug/cloudflare" params={{ orgSlug: org }}>
              {t("client.return")}
            </Link>
          </Button>
        )
      }
    >
      <div className="mx-auto w-full max-w-[700px]">
        {me && !admin ? (
          <p role="alert" className="text-sm text-muted-foreground">
            {t("client.adminOnly")}
          </p>
        ) : client.error ? (
          <Problem
            error={client.error}
            retry={() => void client.refetch()}
            busy={client.isFetching}
          />
        ) : !client.data ? (
          <Skeleton aria-busy="true" className="h-72 rounded-2xl" />
        ) : configured && !editing ? (
          <Section
            title={t("client.instanceTitle")}
            hint={t("client.instanceHint")}
          >
            <Row label={t("client.id")}>
              <code className="font-mono text-xs break-all text-muted-foreground">
                {client.data.clientId}
              </code>
            </Row>
            <div className="mt-4 flex flex-wrap justify-end gap-2 border-t border-border pt-4">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  remove.reset()
                  setConfirm(true)
                }}
              >
                {t("client.remove")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setEditing(true)}
              >
                {t("client.replace")}
              </Button>
            </div>
          </Section>
        ) : (
          <Section
            title={t("client.title")}
            hint={t(configured ? "client.replaceHint" : "client.hint")}
          >
            <OAuthClientForm
              client={client.data}
              onSaved={() => void saved()}
              {...(configured ? { onCancel: () => setEditing(false) } : {})}
            />
          </Section>
        )}
      </div>
      {confirm && (
        <Confirmation
          title={t("client.removeTitle")}
          description={t("client.removeHint")}
          confirm={t("client.remove")}
          destructive
          pending={remove.isPending}
          error={remove.error}
          onClose={() => setConfirm(false)}
          onConfirm={() =>
            remove.mutate(undefined, { onSuccess: () => setConfirm(false) })
          }
        />
      )}
    </ShellPage>
  )
}
