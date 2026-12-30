// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { createFileRoute } from "@tanstack/react-router"
import { RiAddLine, RiDeleteBinLine, RiKey2Line } from "@remixicon/react"
import { useTranslation } from "react-i18next"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { cn } from "@workspace/ui/lib/utils"
import { createPageHead } from "../../../lib/page-metadata"
import { ShellPage } from "../../../components/layout/AppShell"
import { CreateTokenDialog } from "../../../components/settings/api-tokens/CreateTokenDialog"
import { useOrganizations } from "../../../lib/organizations"
import { useApiTokens, useRevokeApiToken } from "../../../lib/api-tokens"
import type { ApiToken } from "../../../lib/api-tokens"

export const Route = createFileRoute("/_authed/settings/access-tokens")({
  head: createPageHead("apiTokens"),
  component: ApiTokensPage,
})

function ApiTokensPage(): React.JSX.Element {
  const { t } = useTranslation("settings")
  const { data: tokens, isLoading } = useApiTokens()
  const [creating, setCreating] = React.useState(false)
  const newTokenRef = React.useRef<HTMLButtonElement>(null)
  const active = (tokens ?? []).filter((tk) => !tk.revoked_at)

  return (
    <ShellPage
      title={t("apiTokens.title")}
      description={t("apiTokens.description")}
      actions={
        // The empty state carries this button until there is a list.
        active.length > 0 ? (
          <NewTokenButton ref={newTokenRef} onClick={() => setCreating(true)} />
        ) : null
      }
    >
      <section aria-label={t("apiTokens.title")} aria-busy={isLoading}>
        {isLoading ? (
          <TokenListSkeleton />
        ) : active.length === 0 ? (
          <EmptyState
            action={
              <NewTokenButton
                ref={newTokenRef}
                onClick={() => setCreating(true)}
              />
            }
          />
        ) : (
          <ul className="divide-y divide-border rounded-2xl bg-panel">
            {active.map((tk) => (
              <TokenRow key={tk.id} token={tk} />
            ))}
          </ul>
        )}
      </section>

      {creating ? (
        <CreateTokenDialog
          onClose={() => setCreating(false)}
          returnFocusRef={newTokenRef}
        />
      ) : null}
    </ShellPage>
  )
}

function TokenListSkeleton(): React.JSX.Element {
  return (
    <div className="divide-y divide-border rounded-2xl bg-panel">
      {[0, 1].map((row) => (
        <div key={row} className="flex items-center gap-3 px-4 py-3">
          <Skeleton className="size-9 shrink-0" />
          <div className="flex-1 space-y-1.5">
            <Skeleton className="h-3 w-32" />
            <Skeleton className="h-2.5 w-48" />
          </div>
        </div>
      ))}
    </div>
  )
}

function TokenRow({ token }: { token: ApiToken }): React.JSX.Element {
  const { t, i18n } = useTranslation("settings")
  const { data: orgs = [] } = useOrganizations()
  const revoke = useRevokeApiToken()
  const [confirming, setConfirming] = React.useState(false)
  const orgName = orgs.find((o) => o.id === token.org_id)?.name
  const date = (iso: string) =>
    new Date(iso).toLocaleDateString(i18n.language, { dateStyle: "medium" })

  const details = [
    orgName,
    token.app_ids
      ? t("apiTokens.row.apps", { count: token.app_ids.length })
      : token.kind === "mcp"
        ? t("apiTokens.row.allApps")
        : null,
    token.scopes.includes("apps:deploy") || token.scopes.includes("admin:*")
      ? t("apiTokens.row.canDeploy")
      : t("apiTokens.row.readOnly"),
    token.kind === "mcp" && token.scopes.includes("apps:write")
      ? t("apiTokens.row.canConfigure")
      : null,
    token.expires_at
      ? t("apiTokens.row.expires", { date: date(token.expires_at) })
      : t("apiTokens.row.noExpiry"),
    token.last_used_at
      ? t("apiTokens.row.lastUsed", { date: date(token.last_used_at) })
      : t("apiTokens.row.neverUsed"),
  ].filter(Boolean)

  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <div className="flex size-10 shrink-0 items-center justify-center rounded-md border border-border bg-background">
        <RiKey2Line className="size-5 text-muted-foreground" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <p className="truncate text-sm font-medium">{token.name}</p>
          <Badge variant="outline">
            {token.kind === "mcp" ? "MCP" : "CLI"}
          </Badge>
        </div>
        <p className="truncate text-xs text-muted-foreground">
          {details.join(" · ")}
        </p>
      </div>
      <Button
        type="button"
        variant="outline"
        size="xs"
        onClick={() =>
          confirming ? revoke.mutate(token.id) : setConfirming(true)
        }
        loading={revoke.isPending}
        className={cn(
          "h-8 gap-1.5 px-2.5",
          confirming
            ? "border-destructive/40 text-destructive hover:bg-destructive/10"
            : "text-muted-foreground hover:text-foreground"
        )}
      >
        <RiDeleteBinLine />
        {confirming ? t("apiTokens.row.confirm") : t("apiTokens.row.revoke")}
      </Button>
    </li>
  )
}

function NewTokenButton(
  props: Pick<React.ComponentProps<typeof Button>, "ref" | "onClick">
): React.JSX.Element {
  const { t } = useTranslation("settings")
  return (
    <Button size="sm" {...props}>
      <RiAddLine />
      {t("apiTokens.new")}
    </Button>
  )
}

function EmptyState({
  action,
}: {
  action: React.ReactNode
}): React.JSX.Element {
  const { t } = useTranslation("settings")
  return (
    <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-panel-border bg-panel-inset px-6 py-12 text-center">
      <div className="flex size-12 items-center justify-center rounded-full bg-muted">
        <RiKey2Line className="size-6 text-muted-foreground" />
      </div>
      <div className="space-y-1">
        <p className="text-sm font-medium">{t("apiTokens.empty")}</p>
        <p className="max-w-sm text-xs text-muted-foreground">
          {t("apiTokens.emptyHint")}
        </p>
      </div>
      {action}
    </div>
  )
}
