// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { createFileRoute } from "@tanstack/react-router"
import {
  RiDeleteBinLine,
  RiEditLine,
  RiHardDrive3Line,
  RiTestTubeLine,
} from "@remixicon/react"
import { useTranslation } from "react-i18next"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@workspace/ui/components/alert-dialog"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { DestinationFormDialog } from "../../../../components/storage/DestinationFormDialog"
import { ProviderMark } from "../../../../components/storage/ProviderMark"
import { ShellPage } from "../../../../components/layout/AppShell"
import { createPageHead } from "../../../../lib/page-metadata"
import { useMembers } from "../../../../lib/memberships"
import {
  testFailureKey,
  useCreateStorageDestination,
  useDeleteStorageDestination,
  useLocalStorageRoot,
  useStorageDestinations,
  useTestStorageDestination,
  useUpdateStorageDestination,
} from "../../../../lib/storage-destinations"
import type { DestinationSubmitOptions } from "../../../../components/storage/DestinationFormDialog"
import type {
  StorageDestination,
  StorageDestinationInput,
} from "../../../../lib/storage-destinations"

export const Route = createFileRoute("/_authed/orgs/$orgSlug/storage")({
  head: createPageHead("storageDestinations"),
  validateSearch: (
    search: Record<string, unknown>
  ): { provider?: "cloudflare-r2" } =>
    search.provider === "cloudflare-r2" ? { provider: search.provider } : {},
  component: StorageDestinationsPage,
})

function destinationUsage(destination: StorageDestination): number {
  return destination.usageCount
}

function destinationDate(
  value: string | null,
  locale: string,
  unavailable: string
): string {
  return value
    ? new Intl.DateTimeFormat(locale, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(new Date(value))
    : unavailable
}

const DESTINATION_COLUMNS =
  "xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1.4fr)_minmax(0,0.9fr)_minmax(0,0.7fr)_minmax(0,0.8fr)_minmax(0,1.3fr)_9rem]"

function DestinationRow({
  destination,
  locale,
  onEdit,
  onDelete,
  onTest,
  pendingCheck,
  deleting,
  canManage,
}: {
  destination: StorageDestination
  locale: string
  onEdit: () => void
  onDelete: () => void
  onTest: (mode: "test" | "restore" | "create") => void
  pendingCheck: "test" | "restore" | "create" | null
  deleting: boolean
  canManage: boolean
}): React.JSX.Element {
  const { t } = useTranslation("storage")
  const usage = destinationUsage(destination)
  const testing = pendingCheck !== null
  const [confirmCheck, setConfirmCheck] = React.useState<
    "restore" | "create" | null
  >(null)
  const isR2 = destination.provider === "cloudflare-r2"
  const missing = destination.lastTestError === "bucket_not_found"
  const used = usage > 0
  const lastTest =
    destination.lastTestStatus === "success"
      ? t("testSucceeded")
      : destination.lastTestStatus === "failure"
        ? t("testFailed")
        : t("neverTested")

  return (
    <li
      className={`grid min-w-0 grid-cols-2 gap-4 border-b border-border p-4 last:border-b-0 xl:items-center ${DESTINATION_COLUMNS}`}
    >
      <div className="col-span-2 flex min-w-0 items-center gap-3 xl:col-span-1">
        <ProviderMark provider={destination.provider} />
        <div className="min-w-0">
          <p className="text-sm font-medium break-words text-foreground">
            {destination.name}
          </p>
          <p className="text-xs text-muted-foreground">
            {t(`providers.${destination.provider}.name`)}
          </p>
        </div>
      </div>
      <div className="min-w-0">
        <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase xl:sr-only">
          {t("endpointColumn")}
        </p>
        <p className="font-mono text-xs break-all text-foreground">
          {destination.kind === "local"
            ? destination.localPath || t("notApplicable")
            : destination.endpoint || t("notApplicable")}
        </p>
      </div>
      <div className="min-w-0">
        <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase xl:sr-only">
          {t("bucketColumn")}
        </p>
        <p className="text-sm break-words text-foreground">
          {destination.kind === "local"
            ? t("notApplicable")
            : destination.bucket || t("notApplicable")}
        </p>
      </div>
      <div className="min-w-0">
        <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase xl:sr-only">
          {t("regionColumn")}
        </p>
        <p className="text-sm break-words text-foreground">
          {destination.kind === "local"
            ? t("notApplicable")
            : destination.region || t("notApplicable")}
        </p>
      </div>
      <div className="min-w-0">
        <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase xl:sr-only">
          {t("usageColumn")}
        </p>
        <p className="text-sm break-words text-foreground">
          {used ? t("usedBy", { count: usage }) : t("unused")}
        </p>
      </div>
      <div className="min-w-0">
        <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase xl:sr-only">
          {t("lastTestColumn")}
        </p>
        <Badge
          variant={
            destination.lastTestStatus === "failure"
              ? "destructive"
              : destination.lastTestStatus === "success"
                ? "default"
                : "secondary"
          }
          className="max-w-full whitespace-normal"
        >
          {testing ? t("testRunning") : lastTest}
        </Badge>
        {destination.lastTestStatus === "failure" ? (
          <p className="mt-1 text-xs text-destructive">
            {t(testFailureKey(destination.lastTestError))}
          </p>
        ) : null}
        {destination.lastTestAt ? (
          <time
            dateTime={destination.lastTestAt}
            className="mt-1 block text-xs text-muted-foreground"
          >
            {destinationDate(destination.lastTestAt, locale, t("neverTested"))}
          </time>
        ) : null}
      </div>
      <div className="col-span-2 flex flex-nowrap items-center justify-end gap-1 xl:col-span-1">
        {canManage ? (
          <>
            <Button
              type="button"
              variant="outline"
              size="icon-lg"
              loading={pendingCheck === "test"}
              disabled={
                deleting ||
                pendingCheck === "restore" ||
                pendingCheck === "create"
              }
              onClick={() => onTest("test")}
              aria-label={testing ? t("testing") : t("test")}
              title={t("test")}
              className="shrink-0"
            >
              <RiTestTubeLine aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-lg"
              onClick={onEdit}
              disabled={testing || deleting}
              aria-label={t("editAction")}
              title={t("editAction")}
              className="shrink-0"
            >
              <RiEditLine aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-lg"
              loading={deleting}
              disabled={used || testing}
              title={used ? t("deleteDisabled") : t("deleteAction")}
              aria-label={deleting ? t("deleting") : t("deleteAction")}
              onClick={onDelete}
              className="shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive"
            >
              <RiDeleteBinLine aria-hidden="true" />
            </Button>
          </>
        ) : null}
      </div>
      {canManage && (isR2 || missing) && (
        <div className="col-span-full flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg bg-panel-inset px-3 py-2">
          <div
            className="min-w-0 flex-1 text-xs text-muted-foreground"
            role="status"
          >
            {missing ? t("createRetryHint") : t("r2RestoreHint")}
            {isR2 && destination.restoreCheckStatus && (
              <p className="mt-1 text-foreground">
                {t(
                  destination.restoreCheckStatus === "success"
                    ? "r2RestoreOk"
                    : "r2RestoreFailed",
                  {
                    date: destinationDate(
                      destination.restoreCheckedAt ?? null,
                      locale,
                      t("neverTested")
                    ),
                  }
                )}
              </p>
            )}
          </div>
          <Button
            size="sm"
            variant="outline"
            type="button"
            disabled={deleting || pendingCheck === "test"}
            loading={pendingCheck === "restore" || pendingCheck === "create"}
            onClick={() => setConfirmCheck(missing ? "create" : "restore")}
          >
            {missing ? t("createRetry") : t("r2Restore")}
          </Button>
          <AlertDialog
            open={confirmCheck !== null}
            onOpenChange={(v) => {
              if (!v) setConfirmCheck(null)
            }}
          >
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {t(confirmCheck === "create" ? "createRetry" : "r2Restore")}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {t(
                    confirmCheck === "create"
                      ? "createRetryConfirm"
                      : "r2RestoreConfirm",
                    {
                      bucket: destination.bucket,
                      name: destination.name,
                    }
                  )}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
                <AlertDialogAction
                  onClick={() => {
                    if (confirmCheck) onTest(confirmCheck)
                  }}
                >
                  {t(confirmCheck === "create" ? "createRetry" : "r2Restore")}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      )}
    </li>
  )
}

function StorageDestinationsPage(): React.JSX.Element {
  const { t, i18n } = useTranslation("storage")
  const { orgSlug } = Route.useParams()
  const { provider } = Route.useSearch()
  const navigate = Route.useNavigate()
  const { data: membership, isLoading: membershipLoading } =
    useMembers(orgSlug)
  const isOwner = membership?.members.some(
    (member) => member.is_me && member.role === "owner"
  )
  const {
    data: destinations = [],
    isLoading,
    error,
  } = useStorageDestinations(orgSlug)
  const { data: localRoot } = useLocalStorageRoot(orgSlug)
  const createDestination = useCreateStorageDestination(orgSlug)
  const updateDestination = useUpdateStorageDestination(orgSlug)
  const testDestination = useTestStorageDestination(orgSlug)
  const deleteDestination = useDeleteStorageDestination(orgSlug)
  const [formOpen, setFormOpen] = React.useState(false)
  const closeForm = () => {
    setFormOpen(false)
    if (provider) void navigate({ search: {}, replace: true })
  }
  const [editing, setEditing] = React.useState<StorageDestination | null>(null)
  // Kept after close so the dialog does not empty itself while animating out.
  const [deleting, setDeleting] = React.useState<StorageDestination | null>(
    null
  )
  const [deleteOpen, setDeleteOpen] = React.useState(false)

  const openCreate = (): void => {
    setEditing(null)
    setFormOpen(true)
  }

  const openEdit = (destination: StorageDestination): void => {
    setEditing(destination)
    setFormOpen(true)
  }

  const handleSave = async (
    input: StorageDestinationInput,
    options: DestinationSubmitOptions
  ): Promise<void> => {
    if (editing) {
      await updateDestination.mutateAsync({
        destinationId: editing.id,
        input,
      })
      closeForm()
      return
    }
    const { destination } = await createDestination.mutateAsync(input)
    closeForm()
    // Prove the destination right away: the row shows the result (and why it
    // failed) without a second click.
    testDestination.mutate({
      destinationId: destination.id,
      createBucket: options.createBucket,
    })
  }

  const handleDelete = (): void => {
    if (!deleting) return
    deleteDestination.mutate(deleting.id)
    setDeleteOpen(false)
  }

  const savePending = createDestination.isPending || updateDestination.isPending

  return (
    <ShellPage
      title={t("title")}
      description={t("description")}
      actions={
        isOwner ? (
          <Button type="button" onClick={openCreate} className="gap-1.5">
            {t("add")}
          </Button>
        ) : membershipLoading ? (
          <Skeleton className="h-9 w-36" />
        ) : null
      }
    >
      <section
        className="min-w-0 rounded-[10px] bg-panel-inset shadow-[0_1px_1px_0_#0000000d] dark:shadow-[0_1px_1px_0_#00000024]"
        aria-label={t("title")}
      >
        {isLoading ? (
          <div
            className="space-y-3 p-4"
            aria-busy="true"
            aria-label={t("loading")}
          >
            <Skeleton className="h-16 w-full rounded-lg" />
            <Skeleton className="h-16 w-full rounded-lg" />
          </div>
        ) : error ? (
          <p className="p-5 text-sm text-destructive" role="alert">
            {error.message}
          </p>
        ) : destinations.length === 0 ? (
          <div className="flex flex-col items-center gap-2 p-10 text-center">
            <RiHardDrive3Line
              className="size-6 text-muted-foreground"
              aria-hidden="true"
            />
            <p className="text-sm font-medium text-foreground">
              {t("emptyTitle")}
            </p>
            <p className="max-w-md text-sm text-muted-foreground">
              {t("emptyBody")}
            </p>
            {isOwner ? (
              <Button
                type="button"
                variant="outline"
                onClick={openCreate}
                className="mt-2"
              >
                {t("add")}
              </Button>
            ) : null}
          </div>
        ) : (
          <>
            <div
              className={`hidden gap-4 border-b border-border px-4 py-3 text-[11px] font-medium tracking-wide text-muted-foreground uppercase xl:grid ${DESTINATION_COLUMNS}`}
              aria-hidden="true"
            >
              <span>{t("nameColumn")}</span>
              <span>{t("endpointColumn")}</span>
              <span>{t("bucketColumn")}</span>
              <span>{t("regionColumn")}</span>
              <span>{t("usageColumn")}</span>
              <span>{t("lastTestColumn")}</span>
              <span className="text-right">{t("actionsColumn")}</span>
            </div>
            <ul>
              {destinations.map((destination) => (
                <DestinationRow
                  key={destination.id}
                  destination={destination}
                  locale={i18n.resolvedLanguage ?? i18n.language}
                  onEdit={() => openEdit(destination)}
                  onDelete={() => {
                    setDeleting(destination)
                    setDeleteOpen(true)
                  }}
                  onTest={(mode) =>
                    testDestination.mutate({
                      destinationId: destination.id,
                      createBucket: mode === "create",
                      restoreCheck: mode === "restore",
                    })
                  }
                  pendingCheck={
                    testDestination.isPending &&
                    testDestination.variables.destinationId === destination.id
                      ? testDestination.variables.createBucket
                        ? "create"
                        : testDestination.variables.restoreCheck
                          ? "restore"
                          : "test"
                      : null
                  }
                  deleting={
                    deleteDestination.isPending &&
                    deleteDestination.variables === destination.id
                  }
                  canManage={Boolean(isOwner)}
                />
              ))}
            </ul>
          </>
        )}
      </section>

      <DestinationFormDialog
        open={formOpen || (!!provider && !!isOwner)}
        initialProvider={provider}
        localRoot={localRoot}
        destination={editing}
        isPending={savePending}
        onOpenChange={(open) => (open ? setFormOpen(true) : closeForm())}
        onSubmit={handleSave}
      />

      <AlertDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {deleting ? t("deleteTitle", { name: deleting.name }) : null}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleting
                ? t("deleteDescription", { name: deleting.name })
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteDestination.isPending}>
              {t("cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => {
                event.preventDefault()
                handleDelete()
              }}
              className="bg-none bg-destructive text-white hover:bg-none hover:bg-destructive/90 active:bg-none"
            >
              {t("deleteConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </ShellPage>
  )
}
