// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { createFileRoute } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@workspace/ui/components/card"
import { Badge } from "@workspace/ui/components/badge"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import { Switch } from "@workspace/ui/components/switch"
import { toast } from "sonner"
import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { createPageHead } from "../../../../../../lib/page-metadata"
import { apiFetch } from "../../../../../../lib/api/client"
import { useApp } from "../../../../../../lib/apps"
import { ApiError } from "../../../../../../lib/api/errors"
import { useDateFormat } from "../../../../../../lib/time-zone"
import { useCanManageRuntime } from "../../../../../../lib/memberships"

export const Route = createFileRoute(
  "/_authed/orgs/$orgSlug/apps/$id/previews"
)({
  head: createPageHead("previews"),
  component: PreviewsPage,
})

interface PreviewDeployment {
  id: string
  pr_number: number
  head_sha: string
  domain: string | null
  container_id: string | null
  status: "pending" | "building" | "running" | "torn_down" | "failed"
  created_at: string
  expires_at: string | null
}

function PreviewsPage() {
  const { t } = useTranslation("apps")
  const { id: appId, orgSlug } = Route.useParams()
  const { canManageRuntime } = useCanManageRuntime(orgSlug)
  const { data: app } = useApp(appId)
  const previewsOn = app?.previewEnabled === true

  const {
    data: previews = [],
    isLoading,
    isError,
  } = useQuery({
    queryKey: ["apps", appId, "previews"],
    queryFn: async () => {
      try {
        return await apiFetch<Array<PreviewDeployment>>(`/apps/${appId}/previews`)
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return []
        throw err
      }
    },
    retry: (failureCount, err) => {
      if (err instanceof ApiError && err.status === 404) return false
      return failureCount < 2
    },
  })

  if (isError) {
    return (
      <div className="flex items-center justify-center p-8">
        <p className="text-sm text-red-600">
          {t("previews.loadFailed")}
        </p>
      </div>
    )
  }

  const activePreview = previews.filter((p) => p.status === "running")
  const inactivePreview = previews.filter((p) => p.status !== "running")

  return (
    <div className="w-full space-y-6 px-4 py-6 md:px-8 md:py-8">
      <div>
        <h1 className="text-xl leading-[26px] font-medium text-foreground">{t("previews.title")}</h1>
        <p className="text-sm text-gray-600">
          {t("previews.description")}
        </p>
      </div>

      {app && (
        <PreviewSettings
          key={`${app.previewEnabled}-${app.previewWildcard ?? ""}-${app.previewTtlDays}`}
          appId={appId}
          gitPreviews={
            app.gitProvider === "github" || app.gitProvider === "gitlab"
          }
          buildUnsupported={PREVIEW_UNSUPPORTED_BUILD_METHODS.has(
            app.buildMethod ?? ""
          )}
          enabled={previewsOn}
          wildcard={app.previewWildcard ?? ""}
          ttlDays={app.previewTtlDays ?? 7}
          fallbackDomain={`preview.${app.slug}`}
          canManage={canManageRuntime}
        />
      )}

      {isLoading && (
        <Card>
          <CardContent className="pt-6">
            <Skeleton className="h-5 w-40" />
          </CardContent>
        </Card>
      )}

      {!isLoading && previews.length === 0 && (
        <div className="rounded-lg border border-dashed border-panel-border bg-panel-inset px-6 py-10">
          <div className="mx-auto max-w-xl space-y-4 text-center">
            <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-muted">
              <svg
                aria-hidden="true"
                className="h-5 w-5 text-muted-foreground"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={1.5}
                  d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"
                />
              </svg>
            </div>

            <div className="space-y-1.5">
              <p className="text-sm font-medium">
                {t("previews.empty")}
              </p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("previews.plan")}
              </p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("previews.rules")}
              </p>
            </div>

            <div className="inline-flex items-center gap-2 rounded-md border border-border bg-background px-3 py-1 text-xs">
              <span
                aria-hidden="true"
                className={
                  previewsOn
                    ? "h-1.5 w-1.5 rounded-full bg-emerald-500"
                    : "h-1.5 w-1.5 rounded-full bg-amber-500"
                }
              />
              <span className="text-muted-foreground">
                {previewsOn ? t("previews.on") : t("previews.offByDefault")}
              </span>
            </div>
          </div>
        </div>
      )}

      {activePreview.length > 0 && (
        <div>
          <h2 className="mb-3 text-base font-medium">{t("previews.active")}</h2>
          <div className="space-y-3">
            {activePreview.map((p) => (
              <PreviewCard
                key={p.id}
                preview={p}
                appId={appId}
                canManage={canManageRuntime}
              />
            ))}
          </div>
        </div>
      )}

      {inactivePreview.length > 0 && (
        <div>
          <h2 className="mb-3 text-base font-medium">{t("previews.inactive")}</h2>
          <div className="space-y-3">
            {inactivePreview.map((p) => (
              <PreviewCard
                key={p.id}
                preview={p}
                appId={appId}
                canManage={canManageRuntime}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

const PREVIEW_DOMAIN_PATTERN =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/

// Mirror of apps/api/src/worker/preview-build-methods.ts. The API stays the
// authority: it answers PREVIEWS_UNSUPPORTED_BUILD_METHOD for anything else.
const PREVIEW_UNSUPPORTED_BUILD_METHODS = new Set(["compose"])

const PREVIEW_ERROR_KEYS = {
  PREVIEW_DOMAIN_CONFLICT: "previews.settings.domainTaken",
  PREVIEWS_UNSUPPORTED_BUILD_METHOD: "previews.settings.buildUnsupported",
} as const

function PreviewSettings({
  appId,
  gitPreviews,
  buildUnsupported,
  enabled,
  wildcard,
  ttlDays,
  fallbackDomain,
  canManage,
}: {
  appId: string
  gitPreviews: boolean
  buildUnsupported: boolean
  enabled: boolean
  wildcard: string
  ttlDays: number
  fallbackDomain: string
  canManage: boolean
}) {
  const { t } = useTranslation("apps")
  const queryClient = useQueryClient()
  const ids = React.useId()
  const [on, setOn] = React.useState(enabled)
  const [domain, setDomain] = React.useState(wildcard)
  const [days, setDays] = React.useState(String(ttlDays))

  const trimmedDomain = domain.trim().toLowerCase()
  const domainInvalid =
    trimmedDomain !== "" && !PREVIEW_DOMAIN_PATTERN.test(trimmedDomain)
  const parsedDays = Number(days)
  const daysInvalid =
    !Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > 30
  const dirty =
    on !== enabled || trimmedDomain !== wildcard || parsedDays !== ttlDays

  const save = useMutation({
    mutationFn: () =>
      apiFetch(`/apps/${appId}`, {
        method: "PATCH",
        // Only what this form changed: a field left alone must not overwrite
        // a newer value saved from another session.
        body: {
          ...(on !== enabled ? { preview_enabled: on } : {}),
          ...(trimmedDomain !== wildcard
            ? { preview_wildcard: trimmedDomain || null }
            : {}),
          ...(parsedDays !== ttlDays ? { preview_ttl_days: parsedDays } : {}),
        },
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["apps", appId] })
      toast.success(t("previews.settings.saved"))
    },
    onError: (err) => {
      if (!(err instanceof ApiError)) {
        toast.error(t("previews.settings.failed"))
        return
      }
      const key =
        err.code in PREVIEW_ERROR_KEYS
          ? PREVIEW_ERROR_KEYS[err.code as keyof typeof PREVIEW_ERROR_KEYS]
          : null
      toast.error(key ? t(key) : err.message)
    },
  })

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">
          {t("previews.settings.title")}
        </CardTitle>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-4"
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            if (canManage && !domainInvalid && !daysInvalid && dirty)
              save.mutate()
          }}
        >
          {!canManage && (
            <p className="text-xs text-muted-foreground">
              {t("previews.ownerOnly")}
            </p>
          )}
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-1">
              <Label htmlFor={`${ids}-on`}>{t("previews.settings.enable")}</Label>
              <p
                id={`${ids}-on-hint`}
                className="text-xs text-muted-foreground"
              >
                {!gitPreviews
                  ? t("previews.settings.githubOnly")
                  : buildUnsupported
                    ? t("previews.settings.buildUnsupported")
                    : t("previews.settings.enableHint")}
              </p>
            </div>
            <Switch
              id={`${ids}-on`}
              checked={on}
              onCheckedChange={setOn}
              // Still lets an app that became unsupported switch previews off.
              disabled={
                !canManage ||
                !gitPreviews ||
                (buildUnsupported && !on) ||
                save.isPending
              }
              aria-describedby={`${ids}-on-hint`}
            />
          </div>
          <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_10rem]">
            <div className="space-y-1.5">
              <Label htmlFor={`${ids}-domain`}>
                {t("previews.settings.domain")}
              </Label>
              <Input
                id={`${ids}-domain`}
                name="preview-domain"
                autoComplete="off"
                spellCheck={false}
                placeholder={fallbackDomain}
                value={domain}
                onChange={(event) => setDomain(event.target.value)}
                disabled={!canManage || !gitPreviews || save.isPending}
                aria-invalid={domainInvalid}
                aria-describedby={`${ids}-domain-hint`}
              />
              <p
                id={`${ids}-domain-hint`}
                role={domainInvalid ? "alert" : undefined}
                className={
                  domainInvalid
                    ? "text-xs text-destructive"
                    : "text-xs text-muted-foreground"
                }
              >
                {domainInvalid
                  ? t("previews.settings.domainInvalid")
                  : t("previews.settings.domainHint", {
                      domain: trimmedDomain || fallbackDomain,
                    })}
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${ids}-days`}>{t("previews.settings.ttl")}</Label>
              <Input
                id={`${ids}-days`}
                name="preview-ttl-days"
                numeric
                min={1}
                max={30}
                value={days}
                onChange={(event) => setDays(event.target.value)}
                disabled={!canManage || !gitPreviews || save.isPending}
                aria-invalid={daysInvalid}
                aria-describedby={`${ids}-days-hint`}
              />
              <p
                id={`${ids}-days-hint`}
                role={daysInvalid ? "alert" : undefined}
                className={
                  daysInvalid
                    ? "text-xs text-destructive"
                    : "text-xs text-muted-foreground"
                }
              >
                {t("previews.settings.ttlHint")}
              </p>
            </div>
          </div>
          {canManage && (
            <Button
              type="submit"
              size="sm"
              loading={save.isPending}
              disabled={!gitPreviews || !dirty || domainInvalid || daysInvalid}
            >
              {t("previews.settings.save")}
            </Button>
          )}
        </form>
      </CardContent>
    </Card>
  )
}

function PreviewCard({
  preview,
  appId,
  canManage,
}: {
  preview: PreviewDeployment
  appId: string
  canManage: boolean
}) {
  const { t } = useTranslation("apps")
  const queryClient = useQueryClient()
  const teardownPreview = useMutation({
    mutationFn: () =>
      apiFetch(`/apps/${appId}/previews/${preview.pr_number}/teardown`, {
        method: "POST",
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ["apps", appId, "previews"],
      })
    },
    onError: (err) => {
      toast.error(
        err instanceof ApiError ? err.message : t("previews.teardownFailed")
      )
    },
  })

  const statusColor: Record<string, string> = {
    pending: "bg-yellow-100 text-yellow-800",
    building: "bg-blue-100 text-blue-800",
    running: "bg-green-100 text-green-800",
    torn_down: "bg-gray-100 text-gray-800",
    failed: "bg-red-100 text-red-800",
  }

  const format = useDateFormat()
  const expiresAt = preview.expires_at
    ? format.dateTime(preview.expires_at)
    : "—"

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-start justify-between">
          <div className="space-y-1">
            <CardTitle className="text-base">PR #{preview.pr_number}</CardTitle>
            <p className="font-mono text-xs text-gray-600">
              {preview.head_sha.slice(0, 7)}
            </p>
          </div>
          <Badge className={statusColor[preview.status]}>
            {preview.status}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {preview.domain && preview.status === "running" && (
          <div className="space-y-2">
            <p className="text-xs font-semibold text-gray-600">{t("previews.previewUrl")}</p>
            <a
              href={`https://${preview.domain}`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-sm break-all text-blue-600 hover:underline"
            >
              https://{preview.domain}
            </a>
          </div>
        )}

        <div className="space-y-2">
          <p className="text-xs font-semibold text-gray-600">Created</p>
          <p className="text-sm">
            {format.dateTime(preview.created_at)}
          </p>
        </div>

        <div className="space-y-2">
          <p className="text-xs font-semibold text-gray-600">Expires</p>
          <p className="text-sm">{expiresAt}</p>
        </div>

        {canManage && preview.status === "running" && (
          <Button
            variant="destructive"
            size="sm"
            onClick={() => teardownPreview.mutate()}
            loading={teardownPreview.isPending}
            className="w-full"
          >
            {teardownPreview.isPending ? t("previews.teardown") : t("previews.teardown")}
          </Button>
        )}
      </CardContent>
    </Card>
  )
}
