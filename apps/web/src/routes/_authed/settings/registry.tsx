// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { createFileRoute } from "@tanstack/react-router"
import {
  RiAddLine,
  RiDeleteBinLine,
  RiPencilLine,
  RiPlugLine,
} from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import { cn } from "@workspace/ui/lib/utils"
import { useTranslation } from "react-i18next"
import { createPageHead } from "../../../lib/page-metadata"
import { ShellPage } from "../../../components/layout/AppShell"
import { RegistryCredentialDialog } from "../../../components/registry/RegistryCredentialDialog"
import { RegistryMark } from "../../../components/registry/RegistryMark"
import { RegistryProviderPicker } from "../../../components/registry/RegistryProviderPicker"
import {
  useDeleteRegistryCredential,
  useRegistryCredentials,
  useTestRegistryCredential,
} from "../../../lib/registry-credentials"
import { registryProviderForHost } from "../../../lib/registry-providers"
import type { RegistryCredential } from "../../../lib/registry-credentials"
import type { RegistryProviderId } from "../../../lib/registry-providers"

export const Route = createFileRoute("/_authed/settings/registry")({
  head: createPageHead("registry"),
  component: RegistryPage,
})

function RegistryPage(): React.JSX.Element {
  const { t } = useTranslation(["settings", "common"])
  const {
    data: credentials,
    isError,
    isFetching,
    refetch,
  } = useRegistryCredentials()
  const [dialogOpen, setDialogOpen] = React.useState(false)
  const [provider, setProvider] = React.useState<RegistryProviderId | null>(
    null
  )

  const openDialog = (id: RegistryProviderId | null): void => {
    setProvider(id)
    setDialogOpen(true)
  }

  return (
    <ShellPage
      title={t("registry.title")}
      description={t("registry.description")}
      actions={
        credentials?.length ? (
          <Button size="sm" onClick={() => openDialog(null)}>
            <RiAddLine className="size-4" />
            {t("registry.new")}
          </Button>
        ) : null
      }
    >
      <section aria-label={t("registry.credentials")}>
        {credentials ? (
          credentials.length === 0 ? (
            <EmptyState onChoose={openDialog} />
          ) : (
            <CredentialList credentials={credentials} />
          )
        ) : isError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-panel p-4 text-sm"
          >
            <p>{t("registry.errors.load")}</p>
            <Button
              variant="outline"
              size="sm"
              loading={isFetching}
              onClick={() => void refetch()}
            >
              {t("common:retry")}
            </Button>
          </div>
        ) : (
          <CredentialListSkeleton />
        )}
      </section>

      <RegistryCredentialDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        initialProvider={provider}
      />
    </ShellPage>
  )
}

// ---------------------------------------------------------------------------
// List + delete
// ---------------------------------------------------------------------------

function CredentialList({
  credentials,
}: {
  credentials: Array<RegistryCredential>
}): React.JSX.Element {
  return (
    <ul className="divide-y divide-border rounded-2xl bg-panel">
      {credentials.map((c) => (
        <CredentialRow key={c.id} credential={c} />
      ))}
    </ul>
  )
}

function CredentialRow({
  credential,
}: {
  credential: RegistryCredential
}): React.JSX.Element {
  const { t } = useTranslation(["settings", "common"])
  const del = useDeleteRegistryCredential()
  const test = useTestRegistryCredential()
  const [confirming, setConfirming] = React.useState(false)
  const [editing, setEditing] = React.useState(false)
  const result = test.data?.result

  const handleDelete = (): void => {
    if (!confirming) {
      setConfirming(true)
      return
    }
    del.mutate(credential.id)
  }

  return (
    <li className="flex flex-wrap items-center gap-3 px-4 py-3">
      <RegistryMark
        provider={registryProviderForHost(credential.registryHost)}
      />
      <div className="min-w-0 flex-[1_1_12rem]">
        <p className="truncate text-sm font-medium">{credential.label}</p>
        <p className="truncate font-mono text-[11px] text-muted-foreground">
          {credential.username}@{credential.registryHost}
        </p>
        <p role="status" className="text-xs">
          {result && !test.isPending ? (
            <span
              className={
                result === "accepted"
                  ? "text-pos-700 dark:text-[#9ae600]"
                  : result === "rejected"
                    ? "text-destructive"
                    : "text-muted-foreground"
              }
            >
              {t(`registry.testResult.${result}`)}
            </span>
          ) : null}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="xs"
          className="h-8 gap-1.5 px-2.5"
          loading={test.isPending}
          onClick={() => test.mutate(credential.id)}
          aria-label={t("registry.testNamed", { name: credential.label })}
        >
          <RiPlugLine className="size-3.5" />
          {t("registry.test")}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="xs"
          className="h-8 gap-1.5 px-2.5"
          onClick={() => setEditing(true)}
          aria-label={t("registry.editNamed", { name: credential.label })}
        >
          <RiPencilLine className="size-3.5" />
          {t("common:edit")}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={handleDelete}
          loading={del.isPending}
          aria-label={t(
            confirming ? "registry.confirmDeleteNamed" : "registry.deleteNamed",
            { name: credential.label }
          )}
          className={cn(
            "h-8 gap-1.5 px-2.5",
            confirming
              ? "border-destructive/40 bg-neg-100 dark:bg-[#4d0218]/60 text-neg-700 dark:text-[#ff637e] hover:bg-destructive/15"
              : "text-muted-foreground hover:text-foreground"
          )}
        >
          <RiDeleteBinLine className="size-3.5" />
          {t(confirming ? "common:confirm" : "common:delete")}
        </Button>
      </div>
      <RegistryCredentialDialog
        open={editing}
        onOpenChange={(next) => {
          setEditing(next)
          // The last result may describe the login that was just replaced.
          if (!next) test.reset()
        }}
        credential={credential}
      />
    </li>
  )
}

function EmptyState({
  onChoose,
}: {
  onChoose: (id: RegistryProviderId) => void
}): React.JSX.Element {
  const { t } = useTranslation("settings")
  return (
    <div className="space-y-5 rounded-xl border border-dashed border-panel-border bg-panel-inset p-5 sm:p-6">
      <div className="space-y-1">
        <h2 className="text-sm font-medium">{t("registry.empty")}</h2>
        <p className="max-w-prose text-sm text-muted-foreground">
          {t("registry.emptyHint")}
        </p>
      </div>
      <RegistryProviderPicker onChoose={onChoose} className="lg:grid-cols-3" />
    </div>
  )
}

function CredentialListSkeleton(): React.JSX.Element {
  return (
    <div className="divide-y divide-border rounded-2xl bg-panel">
      {Array.from({ length: 2 }).map((_, i) => (
        <div key={i} className="flex items-center gap-3 px-4 py-3">
          <div className="size-9 rounded-md skeleton-surface" />
          <div className="flex-1 space-y-1.5">
            <div className="h-3 w-32 rounded skeleton-surface" />
            <div className="h-2.5 w-48 rounded skeleton-surface" />
          </div>
          <div className="h-7 w-16 rounded-md skeleton-surface" />
        </div>
      ))}
    </div>
  )
}
