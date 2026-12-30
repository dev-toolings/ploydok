// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { RiArrowLeftLine, RiExternalLinkLine } from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../i18n/dialog"
import { ApiError } from "../../lib/api"
import {
  useCreateRegistryCredential,
  useUpdateRegistryCredential,
} from "../../lib/registry-credentials"
import {
  REGISTRY_PROVIDERS,
  registryProviderForHost,
} from "../../lib/registry-providers"
import { RegistryMark } from "./RegistryMark"
import { RegistryProviderPicker } from "./RegistryProviderPicker"
import type { RegistryCredential } from "../../lib/registry-credentials"
import type {
  RegistryProvider,
  RegistryProviderId,
} from "../../lib/registry-providers"

interface RegistryCredentialDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Skips the registry choice when the user already made it. */
  initialProvider?: RegistryProviderId | null
  /** Edits this credential instead of creating one. */
  credential?: RegistryCredential
  onCreated?: (id: string) => void
}

export function RegistryCredentialDialog({
  open,
  onOpenChange,
  initialProvider = null,
  credential,
  onCreated,
}: RegistryCredentialDialogProps): React.JSX.Element {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] grid-cols-1 overflow-y-auto sm:max-w-xl">
        {/* Unmounted on close, so every opening starts from a clean form. */}
        <DialogBody
          initialProvider={
            credential
              ? registryProviderForHost(credential.registryHost)
              : initialProvider
          }
          credential={credential}
          onClose={() => onOpenChange(false)}
          onCreated={onCreated}
        />
      </DialogContent>
    </Dialog>
  )
}

function DialogBody({
  initialProvider,
  credential,
  onClose,
  onCreated,
}: {
  initialProvider: RegistryProviderId | null
  credential?: RegistryCredential
  onClose: () => void
  onCreated?: (id: string) => void
}): React.JSX.Element {
  const { t } = useTranslation("settings")
  const [providerId, setProviderId] = React.useState(initialProvider)
  const provider = REGISTRY_PROVIDERS.find((p) => p.id === providerId)

  return (
    <>
      <DialogHeader>
        <DialogTitle className="pr-8">{t(credential ? "registry.edit" : "registry.new")}</DialogTitle>
        <DialogDescription>
          {t(
            credential
              ? "registry.editHint"
              : provider
                ? "registry.formHint"
                : "registry.chooseProvider"
          )}
        </DialogDescription>
      </DialogHeader>
      {provider ? (
        <CredentialForm
          key={provider.id}
          provider={provider}
          credential={credential}
          onChangeProvider={() => setProviderId(null)}
          onClose={onClose}
          onCreated={onCreated}
        />
      ) : (
        <RegistryProviderPicker onChoose={setProviderId} />
      )}
    </>
  )
}

function CredentialForm({
  provider,
  credential,
  onChangeProvider,
  onClose,
  onCreated,
}: {
  provider: RegistryProvider
  credential?: RegistryCredential
  onChangeProvider: () => void
  onClose: () => void
  onCreated?: (id: string) => void
}): React.JSX.Element {
  const { t } = useTranslation(["settings", "common"])
  const create = useCreateRegistryCredential()
  const update = useUpdateRegistryCredential()
  const isPending = create.isPending || update.isPending
  const name = t(`registry.providers.${provider.id}.name`)
  const [label, setLabel] = React.useState(
    credential?.label ?? (provider.id === "other" ? "" : name)
  )
  const [host, setHost] = React.useState(
    credential?.registryHost ?? provider.host
  )
  const [username, setUsername] = React.useState(credential?.username ?? "")
  const [password, setPassword] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (isPending) return
    if (
      !label.trim() ||
      !host.trim() ||
      !username.trim() ||
      (!password && !credential)
    ) {
      setError(t("registry.errors.required"))
      return
    }
    setError(null)
    try {
      const fields = {
        label: label.trim(),
        registryHost: host.trim(),
        username: username.trim(),
      }
      if (credential) {
        await update.mutateAsync({
          id: credential.id,
          ...fields,
          ...(password ? { password } : {}),
        })
      } else {
        const created = await create.mutateAsync({ ...fields, password })
        onCreated?.(created.id)
      }
      onClose()
    } catch (err) {
      const code = err instanceof ApiError ? err.code : null
      setError(
        code === "REGISTRY_LOGIN_REJECTED"
          ? t("registry.errors.rejected")
          : code === "REGISTRY_HOST_INVALID"
            ? t("registry.errors.host")
            : code === "REGISTRY_PASSWORD_REQUIRED"
              ? t("registry.errors.passwordRequired")
              : err instanceof Error
              ? err.message
              : t("registry.errors.generic")
      )
    }
  }

  return (
    <form
      onSubmit={(event) => void handleSubmit(event)}
      className="min-w-0 space-y-4"
      noValidate
    >
      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-panel-border/70 bg-panel-inset p-3">
        <RegistryMark provider={provider.id} />
        <div className="min-w-0 flex-[1_1_9rem]">
          <p className="text-sm font-medium text-foreground">{name}</p>
          {!provider.hostEditable ? (
            <p className="font-mono text-xs text-muted-foreground">
              {provider.host}
            </p>
          ) : null}
        </div>
        {!credential ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onChangeProvider}
            disabled={isPending}
            className="ml-auto gap-1.5"
          >
            <RiArrowLeftLine aria-hidden="true" />
            {t("registry.changeProvider")}
          </Button>
        ) : null}
      </div>

      {provider.hostEditable ? (
        <Field
          id="registry-host"
          label={t("registry.host")}
          hint={t(`registry.providers.${provider.id}.hostHint`)}
        >
          <Input
            id="registry-host"
            name="registry-host"
            value={host}
            onChange={(event) => setHost(event.target.value)}
            placeholder="registry.example.com"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            className="font-mono"
            required
          />
        </Field>
      ) : null}

      <Field
        id="registry-username"
        label={t("registry.username")}
        hint={t(`registry.providers.${provider.id}.usernameHint`)}
      >
        <Input
          id="registry-username"
          name="registry-username"
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          required
        />
      </Field>

      <Field
        id="registry-password"
        label={t("registry.password")}
        hint={t(`registry.providers.${provider.id}.tokenHint`)}
      >
        <Input
          id="registry-password"
          name="registry-password"
          type="password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          autoComplete="new-password"
          placeholder={credential ? t("registry.keepPassword") : undefined}
          required={!credential}
        />
        {provider.tokenUrl ? (
          <a
            href={provider.tokenUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-xs font-medium text-foreground underline underline-offset-2"
          >
            {t(`registry.providers.${provider.id}.tokenLink`)}
            <RiExternalLinkLine aria-hidden="true" className="size-3.5" />
          </a>
        ) : null}
      </Field>

      <Field id="registry-label" label={t("registry.label")}>
        <Input
          id="registry-label"
          name="registry-label"
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          maxLength={64}
          autoComplete="off"
          required
        />
      </Field>

      {error ? (
        <p className="text-sm wrap-anywhere text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {t("registry.passwordHint")}
      </p>

      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          onClick={onClose}
          disabled={isPending}
        >
          {t("common:cancel")}
        </Button>
        <Button type="submit" loading={isPending}>
          {t(
            isPending
              ? "registry.testing"
              : credential
                ? "common:save"
                : "registry.testAndSave"
          )}
        </Button>
      </DialogFooter>
    </form>
  )
}

function Field({
  id,
  label,
  hint,
  children,
}: {
  id: string
  label: string
  hint?: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      {children}
    </div>
  )
}
