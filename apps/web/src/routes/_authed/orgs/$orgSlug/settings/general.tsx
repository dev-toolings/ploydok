// SPDX-License-Identifier: AGPL-3.0-only
import { createFileRoute } from "@tanstack/react-router"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@workspace/ui/components/card"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import { useTranslation } from "react-i18next"
import { DeleteWorkspaceDialog } from "../../../../../components/settings/DeleteWorkspaceDialog"
import { createPageHead } from "../../../../../lib/page-metadata"
import { useCurrentOrganization } from "../../../../../lib/organizations"
import { useMembers } from "../../../../../lib/memberships"
import type * as React from "react"

export const Route = createFileRoute("/_authed/orgs/$orgSlug/settings/general")(
  {
    head: createPageHead("general"),
    component: GeneralSettingsPage,
  }
)

function GeneralSettingsPage(): React.JSX.Element {
  const { t } = useTranslation("workspace")
  const { orgSlug } = Route.useParams()
  const organization = useCurrentOrganization()
  const membersQuery = useMembers(orgSlug)
  const isOwner =
    membersQuery.data?.members.some(
      (member) => member.is_me && member.role === "owner"
    ) ?? false
  const canManage = organization?.slug === orgSlug && isOwner

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle>{t("settings.identity")}</CardTitle>
          <CardDescription>{t("settings.identityHint")}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 md:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ws-name">{t("settings.name")}</Label>
            <Input id="ws-name" readOnly value={organization?.name ?? ""} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ws-slug">{t("settings.slug")}</Label>
            <Input
              id="ws-slug"
              readOnly
              value={organization?.slug ?? ""}
              className="font-mono text-sm"
            />
          </div>
        </CardContent>
      </Card>

      <Card className="border-destructive/50">
        <CardHeader>
          <CardTitle className="text-destructive">
            {t("settings.danger")}
          </CardTitle>
          <CardDescription>{t("settings.dangerHint")}</CardDescription>
        </CardHeader>
        <CardContent>
          {canManage ? (
            <DeleteWorkspaceDialog
              key={organization.id}
              organization={organization}
            >
              <Button variant="destructive">{t("settings.delete")}</Button>
            </DeleteWorkspaceDialog>
          ) : (
            <Button variant="destructive" disabled>
              {t("settings.delete")}
            </Button>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
