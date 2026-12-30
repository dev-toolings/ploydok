// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { createFileRoute } from "@tanstack/react-router"
import { RiAddLine } from "@remixicon/react"
import { useTranslation } from "react-i18next"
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
import { DestinationsTable } from "../../../../components/storage/DestinationsTable"
import { ShellPage, ShellPanel } from "../../../../components/layout/AppShell"
import { createPageHead } from "../../../../lib/page-metadata"
import { useMembers } from "../../../../lib/memberships"
import {
  isR2KeyLeft,
  useCreateStorageDestination,
  useDeleteStorageDestination,
  useLocalStorageRoot,
  useStorageDestinations,
  useTestStorageDestination,
  useUpdateStorageDestination,
} from "../../../../lib/storage-destinations"
import type { DestinationCheck } from "../../../../components/storage/DestinationsTable"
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

function StorageDestinationsPage(): React.JSX.Element {
  const { t } = useTranslation(["storage", "common"])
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
    isFetching,
    error,
    refetch,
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
  // Cloudflare did not revoke the key: the owner may delete anyway.
  const [keyLeft, setKeyLeft] = React.useState(false)
  const [checking, setChecking] = React.useState<{
    destination: StorageDestination
    check: "restore" | "create"
  } | null>(null)
  const [checkOpen, setCheckOpen] = React.useState(false)

  const openCreate = (): void => {
    setEditing(null)
    setFormOpen(true)
  }

  // Stable handlers: a new identity would rebuild the table cells.
  const openEdit = React.useCallback((destination: StorageDestination) => {
    setEditing(destination)
    setFormOpen(true)
  }, [])

  const openDelete = React.useCallback((destination: StorageDestination) => {
    setDeleting(destination)
    setKeyLeft(false)
    setDeleteOpen(true)
  }, [])

  const openCheck = React.useCallback(
    (destination: StorageDestination, check: "restore" | "create") => {
      setChecking({ destination, check })
      setCheckOpen(true)
    },
    []
  )

  const { mutate: runCheck } = testDestination
  const handleCheck = React.useCallback(
    (destination: StorageDestination, check: DestinationCheck = "test") =>
      runCheck({
        destinationId: destination.id,
        createBucket: check === "create",
        restoreCheck: check === "restore",
      }),
    [runCheck]
  )
  const handleTest = React.useCallback(
    (destination: StorageDestination) => handleCheck(destination),
    [handleCheck]
  )

  const checkVariables = testDestination.isPending
    ? testDestination.variables
    : null
  const rows = destinations.map((destination) => ({
    destination,
    pendingCheck:
      checkVariables?.destinationId !== destination.id
        ? null
        : checkVariables.createBucket
          ? ("create" as const)
          : checkVariables.restoreCheck
            ? ("restore" as const)
            : ("test" as const),
    deleting:
      deleteDestination.isPending &&
      deleteDestination.variables.destinationId === destination.id,
  }))

  const handleCreated = (
    destination: StorageDestination,
    options: DestinationSubmitOptions = { createBucket: false }
  ): void => {
    closeForm()
    // Prove the destination right away: the row shows the result (and why it
    // failed) without a second click.
    testDestination.mutate({
      destinationId: destination.id,
      createBucket: options.createBucket,
    })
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
    handleCreated(destination, options)
  }

  const handleDelete = (): void => {
    if (!deleting) return
    deleteDestination.mutate(
      { destinationId: deleting.id, force: keyLeft },
      {
        onError: (failure) => {
          if (!isR2KeyLeft(failure)) return
          setDeleting(deleting)
          setKeyLeft(true)
          setDeleteOpen(true)
        },
      }
    )
    setDeleteOpen(false)
  }

  const savePending = createDestination.isPending || updateDestination.isPending

  return (
    <ShellPage
      title={t("title")}
      description={t("description")}
      actions={
        // The empty state carries this button until there is a destination.
        isOwner && destinations.length > 0 ? (
          <Button type="button" size="sm" onClick={openCreate}>
            <RiAddLine className="size-4" aria-hidden="true" />
            {t("add")}
          </Button>
        ) : membershipLoading ? (
          <Skeleton className="h-8 w-36" />
        ) : null
      }
    >
      {isLoading ? (
        <div role="status" aria-label={t("loading")}>
          <Skeleton className="h-44 rounded-2xl" />
        </div>
      ) : error && destinations.length === 0 ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-panel p-4 text-sm"
        >
          <p>{t("loadFailed")}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            loading={isFetching}
            onClick={() => void refetch()}
          >
            {t("common:retry")}
          </Button>
        </div>
      ) : destinations.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-1 rounded-2xl border border-dashed border-panel-border bg-panel-inset px-4 py-16 text-center">
          <p className="text-sm font-medium">{t("emptyTitle")}</p>
          <p className="max-w-md text-sm text-muted-foreground">
            {t("emptyBody")}
          </p>
          {isOwner ? (
            <Button
              type="button"
              size="sm"
              onClick={openCreate}
              className="mt-3"
            >
              <RiAddLine className="size-4" aria-hidden="true" />
              {t("add")}
            </Button>
          ) : null}
        </div>
      ) : (
        <ShellPanel title={t("listTitle")} description={t("listHint")}>
          <DestinationsTable
            rows={rows}
            canManage={Boolean(isOwner)}
            onTest={handleTest}
            onConfirmCheck={openCheck}
            onEdit={openEdit}
            onDelete={openDelete}
          />
        </ShellPanel>
      )}

      <DestinationFormDialog
        org={orgSlug}
        open={formOpen || (!!provider && !!isOwner)}
        initialProvider={provider}
        localRoot={localRoot}
        destination={editing}
        isPending={savePending}
        onOpenChange={(open) => (open ? setFormOpen(true) : closeForm())}
        onSubmit={handleSave}
        onCreated={handleCreated}
      />

      <AlertDialog open={checkOpen} onOpenChange={setCheckOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {checking
                ? t(checking.check === "create" ? "createRetry" : "r2Restore")
                : null}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {checking
                ? t(
                    checking.check === "create"
                      ? "createRetryConfirm"
                      : "r2RestoreConfirm",
                    {
                      bucket: checking.destination.bucket,
                      name: checking.destination.name,
                    }
                  )
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (checking) handleCheck(checking.destination, checking.check)
              }}
            >
              {checking
                ? t(checking.check === "create" ? "createRetry" : "r2Restore")
                : null}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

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
                ? keyLeft
                  ? t("r2Connected.keyLeft", { bucket: deleting.bucket })
                  : t("deleteDescription", { name: deleting.name })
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
              {t(keyLeft ? "r2Connected.deleteAnyway" : "deleteConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </ShellPage>
  )
}
