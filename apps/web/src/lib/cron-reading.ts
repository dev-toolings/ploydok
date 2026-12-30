// SPDX-License-Identifier: AGPL-3.0-only
import i18n from "./i18n"
import type { TFunction } from "i18next"

/**
 * Plain reading of a crontab: five numeric fields, `*`, `a`, `a-b`, `/n` steps
 * and `,` lists; day of week 0 or 7 is Sunday. The API accepts more (names,
 * `L`, `#`): those expressions run, but have no reading here.
 */
export const cronFields = ["minute", "hour", "day", "month", "weekday"] as const
type Field = (typeof cronFields)[number]

type Part =
  | { kind: "any"; step: number }
  | { kind: "value"; value: number }
  | { kind: "range"; from: number; to: number; step: number }
  | { kind: "from"; from: number; step: number }

const bounds: Record<Field, [number, number]> = {
  minute: [0, 59],
  hour: [0, 23],
  day: [1, 31],
  month: [1, 12],
  weekday: [0, 7],
}

function parseField(raw: string, field: Field): Array<Part> | null {
  const [min, max] = bounds[field]
  const number = (text: string) => {
    const value = /^\d+$/.test(text) ? Number(text) : NaN
    return value >= min && value <= max ? value : null
  }
  const parts: Array<Part> = []
  for (const piece of raw.split(",")) {
    const [range, stepText] = piece.split("/")
    const step = stepText === undefined ? 1 : Number(stepText)
    if (!Number.isInteger(step) || step < 1 || piece.split("/").length > 2)
      return null
    if (range === "*") {
      parts.push({ kind: "any", step })
      continue
    }
    const [fromText, toText] = range.split("-")
    const from = number(fromText)
    if (from === null) return null
    if (toText !== undefined) {
      const to = number(toText)
      if (to === null || to < from) return null
      parts.push({ kind: "range", from, to, step })
    } else if (stepText !== undefined) parts.push({ kind: "from", from, step })
    else parts.push({ kind: "value", value: from })
  }
  return parts
}

function names(field: Field, value: number) {
  if (field === "month")
    return new Intl.DateTimeFormat(i18n.language, {
      month: "long",
      timeZone: "UTC",
    }).format(Date.UTC(2024, value - 1, 1))
  if (field === "weekday")
    return new Intl.DateTimeFormat(i18n.language, {
      weekday: "long",
      timeZone: "UTC",
    }).format(Date.UTC(2024, 0, 7 + value))
  return new Intl.NumberFormat(i18n.language).format(value)
}

function list(items: Array<string>) {
  return new Intl.ListFormat(i18n.language, {
    type: "conjunction",
  }).format(items)
}

function partMeaning(part: Part, field: Field, t: TFunction<"crons">) {
  const step = (n: number) => t(`cronStep_${field}`, { count: n, n })
  switch (part.kind) {
    case "any":
      return part.step === 1 ? t(`cronAny_${field}`) : step(part.step)
    case "value":
      return names(field, part.value)
    case "range": {
      const span = t("cronRange", {
        from: names(field, part.from),
        to: names(field, part.to),
      })
      return part.step === 1 ? span : `${span}, ${step(part.step)}`
    }
    case "from":
      return t("cronFromStep", {
        from: names(field, part.from),
        step: step(part.step),
      })
  }
}

export type CronFieldReading = { field: Field; raw: string; meaning: string }

/** One row per crontab field, or null when the expression is not valid. */
export function crontabBreakdown(
  expression: string,
  t: TFunction<"crons">
): Array<CronFieldReading> | null {
  const raw = expression.trim().split(/\s+/)
  if (raw.length !== 5) return null
  const rows: Array<CronFieldReading> = []
  for (const [index, field] of cronFields.entries()) {
    const parts = parseField(raw[index], field)
    if (!parts) return null
    rows.push({
      field,
      raw: raw[index],
      meaning: list(parts.map((part) => partMeaning(part, field, t))),
    })
  }
  return rows
}

const pad = (value: number) => String(value).padStart(2, "0")

/** The schedule in plain words, or null when it cannot be read. */
export function describeCrontab(expression: string, t: TFunction<"crons">) {
  const raw = expression.trim().split(/\s+/)
  if (raw.length !== 5) return null
  const parsed = cronFields.map((field, index) => parseField(raw[index], field))
  if (parsed.some((parts) => parts === null)) return null
  const [minute, hour, day, month, weekday] = parsed as Array<Array<Part>>
  const every = (parts: Array<Part>) =>
    parts.length === 1 && parts[0].kind === "any" && parts[0].step === 1
  const values = (parts: Array<Part>) =>
    parts.every((part) => part.kind === "value")
      ? parts.map((part) => (part.kind === "value" ? part.value : 0))
      : null
  const minutes = values(minute)
  const hours = values(hour)
  const anyStep = (parts: Array<Part>) =>
    parts.length === 1 && parts[0].kind === "any" ? parts[0].step : null

  const minuteStep = anyStep(minute)
  const hourStep = anyStep(hour)
  const fixedTime = !!minutes && !!hours && minutes.length * hours.length <= 6
  let time: string
  if (every(minute) && every(hour)) time = t("cronEveryMinute")
  else if (minuteStep && every(hour))
    time = t("cronStep_minute", { count: minuteStep, n: minuteStep })
  else if (minutes?.length === 1 && every(hour))
    time = t("cronAtMinuteEveryHour", { minute: minutes[0] })
  else if (minutes?.length === 1 && hourStep)
    time = t("cronAtMinuteHourStep", {
      minute: minutes[0],
      step: t("cronStep_hour", { count: hourStep, n: hourStep }),
    })
  else if (fixedTime)
    time = t("cronAt", {
      times: list(
        hours.flatMap((h) => minutes.map((m) => `${pad(h)}:${pad(m)}`))
      ),
    })
  else
    time = [
      `${t("cronField_minute")} ${partsText(minute, "minute", t)}`,
      every(hour)
        ? null
        : `${t("cronField_hour").toLocaleLowerCase(i18n.language)} ${partsText(hour, "hour", t)}`,
    ]
      .filter(Boolean)
      .join(", ")

  const dayText = every(day) ? null : dayPhrase(day, "day", t)
  const weekdayText = every(weekday) ? null : dayPhrase(weekday, "weekday", t)
  const days =
    dayText && weekdayText
      ? t("cronEither", { first: dayText, second: weekdayText })
      : (dayText ?? weekdayText)
  // A fixed time reads best after its days ("le lundi à 09:30"), a frequency before them.
  const when = fixedTime
    ? `${days ?? t("cronEveryDay")} ${time}`
    : [time, days].filter(Boolean).join(", ")
  const text = every(month)
    ? when
    : `${when}, ${t("cronInMonths", { months: partsText(month, "month", t) })}`
  return text.charAt(0).toLocaleUpperCase(i18n.language) + text.slice(1)
}

function partsText(parts: Array<Part>, field: Field, t: TFunction<"crons">) {
  return list(parts.map((part) => partMeaning(part, field, t)))
}

function dayPhrase(
  parts: Array<Part>,
  field: "day" | "weekday",
  t: TFunction<"crons">
) {
  return list(
    parts.map((part) => {
      if (part.kind === "value")
        return t(`cronOn_${field}`, { value: names(field, part.value) })
      if (part.kind === "range" && part.step === 1)
        return t(`cronSpan_${field}`, {
          from: names(field, part.from),
          to: names(field, part.to),
        })
      return `${t(`cronField_${field}`).toLocaleLowerCase(i18n.language)} ${partMeaning(part, field, t)}`
    })
  )
}
