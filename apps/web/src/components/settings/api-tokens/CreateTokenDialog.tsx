// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { RiRobot2Line, RiTerminalLine } from "@remixicon/react"
import { useTranslation } from "react-i18next"
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@workspace/ui/components/tabs"
import { cn } from "@workspace/ui/lib/utils"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../i18n/dialog"
import { useCreateCliToken, useCreateMcpToken } from "../../../lib/api-tokens"
import { CliTokenForm, CliTokenResult } from "./CliTokenForm"
import { McpTokenForm } from "./McpTokenForm"
import { McpTokenResult } from "./McpTokenResult"

/** Mount it to open it: closing unmounts the form and the token with it. */
export function CreateTokenDialog({
  onClose,
  returnFocusRef,
}: {
  onClose: () => void
  returnFocusRef: React.RefObject<HTMLButtonElement | null>
}): React.JSX.Element {
  const { t } = useTranslation("settings")
  const [name, setName] = React.useState("")
  const mcp = useCreateMcpToken()
  // Kept out of the state and of the mutation cache: never rendered.
  const cliToken = React.useRef<string | null>(null)
  const cli = useCreateCliToken((value) => {
    // Ignore a response delivered after navigation.
    if (cliToken.current !== null) cliToken.current = value
  })

  React.useEffect(() => {
    cliToken.current = ""
    return () => {
      cliToken.current = null
    }
  }, [])

  const pending = mcp.isPending || cli.isPending
  const created = mcp.isSuccess || cli.isSuccess
  const close = (): void => {
    if (!pending) onClose()
  }

  return (
    <Dialog open onOpenChange={(next) => !next && close()}>
      <DialogContent
        showCloseButton={!pending}
        // The token is shown once: a stray click outside must not lose it.
        onInteractOutside={(event) => {
          if (created) event.preventDefault()
        }}
        // No DialogTrigger here, so Radix cannot give the focus back itself.
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          returnFocusRef.current?.focus()
        }}
        className={cn(
          "max-h-[90dvh] overflow-y-auto",
          mcp.isSuccess ? "sm:max-w-2xl" : "sm:max-w-lg"
        )}
      >
        {mcp.isSuccess ? (
          <McpTokenResult token={mcp.data.token} onClose={close} />
        ) : cli.isSuccess ? (
          <CliTokenResult token={cliToken} onClose={close} />
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{t("apiTokens.new")}</DialogTitle>
              <DialogDescription>{t("apiTokens.newHint")}</DialogDescription>
            </DialogHeader>
            <Tabs defaultValue="mcp" className="min-w-0 gap-4">
              <TabsList
                className="w-full"
                aria-label={t("apiTokens.kind.label")}
              >
                <TabsTrigger value="mcp" disabled={pending}>
                  <RiRobot2Line aria-hidden="true" />
                  {t("apiTokens.kind.mcp")}
                </TabsTrigger>
                <TabsTrigger value="cli" disabled={pending}>
                  <RiTerminalLine aria-hidden="true" />
                  {t("apiTokens.kind.cli")}
                </TabsTrigger>
              </TabsList>
              <TabsContent value="mcp">
                <McpTokenForm
                  name={name}
                  onNameChange={setName}
                  create={mcp}
                  onCancel={close}
                />
              </TabsContent>
              <TabsContent value="cli">
                <CliTokenForm
                  name={name}
                  onNameChange={setName}
                  create={cli}
                  onCancel={close}
                />
              </TabsContent>
            </Tabs>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
