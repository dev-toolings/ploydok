// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { R2BucketNameSchema, R2_JURISDICTIONS } from "@ploydok/shared"
import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { useR2Buckets, useZones } from "../../lib/cloudflare"
import { useCreateConnectedR2Destination } from "../../lib/storage-destinations"
import { Choice, Problem, TextField } from "../cloudflare/Controls"
import { DialogFooter } from "../i18n/dialog"
import type { R2Jurisdiction } from "@ploydok/shared"
import type { StorageDestination } from "../../lib/storage-destinations"

/** Not a valid bucket name: it cannot hide a real one. */
const NEW_BUCKET = "+new"

/** `crypto.randomUUID` is missing on plain http, outside localhost. */
function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"))
  return hex
    .join("")
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5")
}

/** Ploydok creates the key itself: the owner only picks the bucket. */
export function ConnectedR2Form({
  org,
  accountId,
  onCreated,
  onCancel,
}: {
  org: string
  /** Null when the connection reaches several accounts. */
  accountId: string | null
  onCreated: (destination: StorageDestination) => void
  onCancel: () => void
}): React.JSX.Element {
  const { t } = useTranslation("storage")
  const create = useCreateConnectedR2Destination(org)
  // One id per destination asked for: sending it again never makes two.
  const request = React.useRef<{ target: string; id: string } | null>(null)
  const [name, setName] = React.useState(() =>
    t("providers.cloudflare-r2.defaultName")
  )
  const [chosenAccount, setChosenAccount] = React.useState("")
  const [jurisdiction, setJurisdiction] =
    React.useState<R2Jurisdiction>("default")
  const [chosenBucket, setChosenBucket] = React.useState("")
  const [newBucket, setNewBucket] = React.useState(() => t("bucketPlaceholder"))

  const zones = useZones(org, !accountId)
  const accounts = [
    ...new Map(
      (zones.data ?? []).flatMap((zone) =>
        zone.accountId
          ? [[zone.accountId, zone.accountName ?? zone.accountId] as const]
          : []
      )
    ),
  ].map(([value, label]) => ({ value, label }))
  const account = accountId ?? (chosenAccount || (accounts.at(0)?.value ?? ""))

  const buckets = useR2Buckets(org, account, jurisdiction)
  const names = buckets.data ?? []
  // Never lands on a bucket that holds something else: the owner picks it.
  const selected = names.includes(chosenBucket) ? chosenBucket : NEW_BUCKET
  const isNew = selected === NEW_BUCKET
  const bucket = isNew ? newBucket.trim() : selected
  const validBucket = R2BucketNameSchema.safeParse(bucket).success
  const loading = zones.isLoading || buckets.isLoading
  const failed = zones.error ?? buckets.error

  return (
    <form
      className="min-w-0 space-y-5"
      noValidate
      onSubmit={(event) => {
        event.preventDefault()
        if (create.isPending) return
        const target = [account, jurisdiction, bucket].join("/")
        if (request.current?.target !== target)
          request.current = { target, id: newId() }
        create
          .mutateAsync({
            id: request.current.id,
            name: name.trim(),
            accountId: account,
            jurisdiction,
            bucket,
            createBucket: isNew,
          })
          .then(
            ({ destination }) => onCreated(destination),
            () => undefined
          )
      }}
    >
      <TextField
        label={t("name")}
        value={name}
        disabled={create.isPending}
        onChange={(event) => setName(event.target.value)}
        required
      />
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {accounts.length > 1 ? (
          <Choice
            label={t("r2Connected.account")}
            value={account}
            onChange={setChosenAccount}
            options={accounts}
            disabled={create.isPending}
          />
        ) : null}
        <Choice
          label={t("r2Jurisdiction")}
          value={jurisdiction}
          onChange={(value) => setJurisdiction(value as R2Jurisdiction)}
          options={R2_JURISDICTIONS.map((value) => ({
            value,
            label: t(`r2Locations.${value}`),
          }))}
          disabled={create.isPending}
        />
        {loading ? (
          <div role="status" aria-label={t("r2Connected.loading")}>
            <Skeleton className="mt-6 h-9 w-full" />
          </div>
        ) : failed ? null : (
          <Choice
            label={t("bucket")}
            value={selected}
            onChange={setChosenBucket}
            options={[
              ...names.map((value) => ({ value, label: value })),
              { value: NEW_BUCKET, label: t("r2Connected.newBucket") },
            ]}
            disabled={create.isPending}
          />
        )}
        {!loading && !failed && isNew ? (
          <TextField
            label={t("r2Connected.newBucketName")}
            hint={t("bucketHint")}
            value={newBucket}
            disabled={create.isPending}
            aria-invalid={!validBucket}
            onChange={(event) => setNewBucket(event.target.value)}
            required
          />
        ) : null}
      </div>
      {failed ? (
        <div className="space-y-2">
          <Problem
            error={failed}
            retry={() =>
              void (zones.error ? zones.refetch() : buckets.refetch())
            }
            busy={zones.isFetching || buckets.isFetching}
          />
          <p className="text-xs text-muted-foreground">
            {t("r2Connected.listHelp")}
          </p>
        </div>
      ) : (
        <p className="text-xs text-pretty text-muted-foreground">
          {t("r2Connected.keyHint")}
        </p>
      )}
      <Problem error={create.error} />
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          onClick={onCancel}
          disabled={create.isPending}
        >
          {t("cancel")}
        </Button>
        <Button
          type="submit"
          loading={create.isPending}
          disabled={
            loading || !!failed || !account || !name.trim() || !validBucket
          }
        >
          {t(create.isPending ? "creating" : "createAndTest")}
        </Button>
      </DialogFooter>
    </form>
  )
}
