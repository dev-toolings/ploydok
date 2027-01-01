// SPDX-License-Identifier: AGPL-3.0-only
import pinoPretty, { type PrettyOptions } from "pino-pretty"

/** Keys rendered elsewhere on the line — never repeated as key=value. */
const RENDERED_KEYS = new Set([
  "level",
  "time",
  "pid",
  "hostname",
  "env",
  "name",
  "msg",
  "method",
  "path",
  "status",
  "durationMs",
])

const HTTP_MSG =
  /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) (\S+) (\d{3}) (\d+)ms$/

type Colors = {
  green: (input: string) => string
  yellow: (input: string) => string
  red: (input: string) => string
  gray: (input: string) => string
  bold: (input: string) => string
}

/** Identity colors for NO_COLOR and tests. */
export const PLAIN_COLORS: Colors = {
  green: (input) => input,
  yellow: (input) => input,
  red: (input) => input,
  gray: (input) => input,
  bold: (input) => input,
}

function colorStatus(status: number, colors: Colors): string {
  const label = String(status)
  if (status >= 500) return colors.red(label)
  if (status >= 400) return colors.yellow(label)
  return colors.green(label)
}

function formatValue(value: unknown): string {
  if (typeof value === "string")
    return value === "" || /[\s"=]/.test(value) ? JSON.stringify(value) : value
  if (value === null || value === undefined) return String(value)
  if (typeof value === "object") return JSON.stringify(value)
  return String(value)
}

function formatFields(
  log: Record<string, unknown>,
  colors: Colors,
  skip: ReadonlySet<string> = RENDERED_KEYS
): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(log)) {
    if (skip.has(key) || value === undefined) continue
    parts.push(`${key}=${formatValue(value)}`)
  }
  return parts.length > 0 ? colors.gray(parts.join(" ")) : ""
}

function channelPrefix(log: Record<string, unknown>, colors: Colors): string {
  return typeof log.name === "string" && log.name.length > 0
    ? `${colors.gray(log.name)}: `
    : ""
}

function httpHead(
  method: string,
  path: string,
  status: number,
  durationMs: string | number,
  colors: Colors
): string {
  return `${colors.bold(method)} ${path} ${colorStatus(status, colors)} ${durationMs}ms`
}

/** The whole line after the level. Exported so it is testable without a worker. */
export function formatLogLine(
  log: Record<string, unknown>,
  messageKey = "msg",
  colors: Colors = PLAIN_COLORS
): string {
  const message =
    typeof log[messageKey] === "string" ? (log[messageKey] as string) : ""
  const prefix = channelPrefix(log, colors)

  if (message === "http request" && typeof log.status === "number") {
    const head = httpHead(
      String(log.method ?? "?"),
      String(log.path ?? "?"),
      log.status,
      typeof log.durationMs === "number" ? log.durationMs : "?",
      colors
    )
    const fields = formatFields(log, colors)
    return fields ? `${prefix}${head}  ${fields}` : `${prefix}${head}`
  }

  const shaped = HTTP_MSG.exec(message)
  if (shaped) {
    const head = httpHead(
      shaped[1]!,
      shaped[2]!,
      Number(shaped[3]),
      shaped[4]!,
      colors
    )
    const fields = formatFields(log, colors)
    return fields ? `${prefix}${head}  ${fields}` : `${prefix}${head}`
  }

  const fields = formatFields(log, colors)
  const body = fields ? `${message}  ${fields}` : message
  return `${prefix}${body}`
}

export default function transport(options: PrettyOptions) {
  return pinoPretty({
    ...options,
    // The JSON block is replaced by formatLogLine. Without singleLine:false,
    // hideObject also drops the end-of-line (pino-pretty appends EOL in the
    // object branch when singleLine is on).
    hideObject: true,
    singleLine: false,
    // No cyan over the whole message: colors are set per field. Levels are
    // restated in full: as soon as customColors is set, pino-pretty drops its
    // default palette and renders every level white.
    customColors:
      "fatal:bgRed,error:red,warn:yellow,info:green,debug:blue,trace:gray,message:reset",
    messageFormat: (log, messageKey, _levelLabel, { colors }) =>
      formatLogLine(
        log as Record<string, unknown>,
        messageKey,
        options.colorize === false ? PLAIN_COLORS : colors
      ),
  })
}
