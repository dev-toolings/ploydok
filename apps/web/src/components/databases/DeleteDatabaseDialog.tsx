// SPDX-License-Identifier: AGPL-3.0-only
import { useDeleteDatabase } from "../../lib/databases"
import { DeleteDialog } from "../i18n/delete-dialog"
import type * as React from "react"
import type { Database } from "../../lib/databases"

interface DeleteDatabaseDialogProps {
  database: Database | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onDeleted?: () => void
}

export function DeleteDatabaseDialog({
  database,
  open,
  onOpenChange,
  onDeleted,
}: DeleteDatabaseDialogProps): React.JSX.Element {
  const deletion = useDeleteDatabase()

  return (
    <DeleteDialog
      kind="database"
      name={database?.name ?? ""}
      open={open}
      onOpenChange={onOpenChange}
      // The mutation reports its own failure.
      errorMessage={() => null}
      onConfirm={async () => {
        if (!database) return
        await deletion.mutateAsync({ id: database.id, name: database.name })
        onDeleted?.()
      }}
    />
  )
}
