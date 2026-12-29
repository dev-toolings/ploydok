// SPDX-License-Identifier: AGPL-3.0-only
import { Link } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import { ErrorSurface } from "./ErrorSurface"
import type * as React from "react"

function HomeIcon({ className }: { className?: string }): React.JSX.Element {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
      <polyline points="9 22 9 12 15 12 15 22" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function NotFoundState(): React.JSX.Element {
  const { t } = useTranslation("errors");
  return (
    <ErrorSurface
      status={404}
      title={t("pageNotFound")}
      description={t("pageNotFoundBody")}
      actions={
        <Button size="lg" asChild>
          <Link to="/dashboard">
            <HomeIcon className="size-4" />
            {t("common:goToDashboard")}
          </Link>
        </Button>
      }
    />
  );
}
