// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { createIsomorphicFn } from "@tanstack/react-start"
import { useTranslation } from "react-i18next"

const COOKIE = "ploydok-tz"
const FALLBACK = "UTC"

/** Every IANA zone. The runtime lists the cities but leaves UTC out. */
export const TIME_ZONES: ReadonlyArray<string> = [
  "UTC",
  ...Intl.supportedValuesOf("timeZone").filter((zone) => zone !== "UTC"),
]

function isTimeZone(value: string | undefined): value is string {
  if (!value) return false
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: value })
    return true
  } catch {
    return false
  }
}

function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}

/**
 * The user's time zone, read from a cookie on the server so a date renders
 * the same there and in the browser. Formatting with the server's own zone
 * showed UTC hours after every full page load, and hydration kept them.
 */
export const readTimeZone = createIsomorphicFn()
  .client((): string => browserTimeZone())
  .server(async (): Promise<string> => {
    try {
      const { getCookies } = await import("@tanstack/react-start/server")
      const value = decodeURIComponent(getCookies()[COOKIE] ?? "")
      return isTimeZone(value) ? value : FALLBACK
    } catch {
      return FALLBACK
    }
  })

/**
 * Stores the browser's zone for the next server render. Returns true when
 * the server did not know it yet (first visit, or the user travelled).
 */
export function rememberTimeZone(rendered: string): boolean {
  const zone = browserTimeZone()
  const secure = window.location.protocol === "https:" ? "; Secure" : ""
  document.cookie = `${COOKIE}=${encodeURIComponent(zone)}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`
  return zone !== rendered
}

const TimeZoneContext = React.createContext<string>(FALLBACK)

export const TimeZoneProvider = TimeZoneContext.Provider

type DateInput = string | number | Date

export interface DateFormat {
  dateTime: (value: DateInput) => string
  date: (value: DateInput) => string
  time: (value: DateInput) => string
}

/** Date formatters pinned to the UI language and user time zone for SSR. */
export function useDateFormat(): DateFormat {
  const { i18n } = useTranslation()
  const locale = i18n.language
  const timeZone = React.useContext(TimeZoneContext)
  return React.useMemo(
    () => ({
      dateTime: (value) => new Date(value).toLocaleString(locale, { timeZone }),
      date: (value) => new Date(value).toLocaleDateString(locale, { timeZone }),
      time: (value) => new Date(value).toLocaleTimeString(locale, { timeZone }),
    }),
    [locale, timeZone]
  )
}

/** A date for JSX that sits outside a component body (table cells). */
export function LocalDateTime({
  value,
  mode = "dateTime",
}: {
  value: DateInput
  mode?: keyof DateFormat
}): React.JSX.Element {
  const format = useDateFormat()
  return <>{format[mode](value)}</>
}
