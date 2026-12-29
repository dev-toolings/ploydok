// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { apiFetch } from "../api"
import { apiBaseUrl, apiWebSocketBaseUrl } from "../api/base"
import i18n from "../i18n"
import { useSseEnabled } from "./use-stream-visibility"

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const ABSOLUTE_MAX_LINES = 10_000

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RuntimeLogSource = "app" | "requests" | "all"

export interface HttpRequestLog {
  method: string
  host: string
  path: string
  status: number
  durationMs: number
  size: number
  requestId: string
}

export interface LogLine {
  request?: HttpRequestLog
  id: number
  text: string
  /** Original styled line for download and exact replay matching. */
  rawText?: string
  t?: number
  stream?: "stdout" | "stderr"
}

export type LogLevel = "all" | "debug" | "info" | "warn" | "error"
export type LogSeverity = Exclude<LogLevel, "all">

// ---------------------------------------------------------------------------
// Level detection — pure helper, exported for tests
// ---------------------------------------------------------------------------

const EXPLICIT_LEVEL_RE =
  /^(?:\[hook:(?:pre|post)\]\s*)?(?:PHP\s+)?(?:\[(ok|debug|info|notice|warn|warning|error|critical|alert|emergency)\]|(debug|info|notice|warn|warning|error|critical|alert|emergency):\s)/i

const ERROR_PATTERNS = [
  /\[ERROR\]/i,
  /\[CRITICAL\]/i,
  /\[ALERT\]/i,
  /\[EMERGENCY\]/i,
  /ERROR:/i,
  /CRITICAL:/i,
  /\bfatal\b/i,
  /\bpanic\b/i,
  // "err:" as a word (e.g. "read err: connection reset") — no trailing \b since ":" is non-word
  /\berr:/i,
  /\b(error|fatal|critical)\b/i,
]

const WARN_PATTERNS = [/\[WARN\]/i, /WARN:/i, /\bwarn(ing)?\b/i]

const DEBUG_PATTERNS = [/\[DEBUG\]/i, /DEBUG:/i, /\bdebug\b/i]

const INFO_PATTERNS = [/\[INFO\]/i, /INFO:/i, /\binfo\b/i]

// Color and text style sequences are terminal metadata, not visible text.
const SGR = new RegExp(String.fromCharCode(27) + "\\[[0-9;:]*m", "g")
export const timestampedLevel =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\s+(DEBUG|INFO|WARN|WARNING|ERROR|FATAL|TRACE)\s+/

// PostgreSQL's default stderr prefix. A SQL statement or a detail mentioning
// "error" belongs to the preceding record, not a second error.
// pg_ctl writes a waiting message without a newline on start and stop.
const POSTGRES_PREFIX_RE =
  /^(waiting for server to (?:start|shut down)\.+\s*)?(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)? (?:[A-Z]{2,6}|[+-]\d{2}(?::?\d{2})?)) (\[\d+\]) (LOG|INFO|NOTICE|DETAIL|STATEMENT|HINT|CONTEXT|QUERY|WARNING|ERROR|FATAL|PANIC|DEBUG[1-5]?):\s*/

export function postgresLogPrefix(text: string) {
  const match = POSTGRES_PREFIX_RE.exec(text)
  if (!match) return null
  const [, waiting, timestamp, pid, label] = match
  const level: LogSeverity =
    label === "ERROR" || label === "FATAL" || label === "PANIC"
      ? "error"
      : label === "WARNING"
        ? "warn"
        : label.startsWith("DEBUG")
          ? "debug"
          : "info"
  return { waiting, timestamp, pid, label, level, length: match[0].length }
}

function detectExplicitLevel(text: string): LogSeverity | null {
  const postgres = postgresLogPrefix(text)
  if (postgres) return postgres.level
  const match = EXPLICIT_LEVEL_RE.exec(text.trim())
  const marker = (match?.[1] ?? match?.[2] ?? timestampedLevel.exec(text)?.[2])?.toLowerCase()
  switch (marker) {
    case "trace":
    case "debug":
      return "debug"
    case "warn":
    case "warning":
      return "warn"
    case "error":
    case "fatal":
    case "critical":
    case "alert":
    case "emergency":
      return "error"
    case "ok":
    case "info":
    case "notice":
      return "info"
    default:
      return null
  }
}

/**
 * Detects the log level of a line based on textual heuristics.
 * Explicit level markers win over message text; unknown lines fall back to info.
 */
export function detectLevel(text: string): LogSeverity {
  const structured = parseStructuredLine(text)
  if (structured) {
    const structuredLevel = levelFromStructured(structured)
    if (structuredLevel) return structuredLevel
  }

  const explicitLevel = detectExplicitLevel(text)
  if (explicitLevel) return explicitLevel

  for (const re of ERROR_PATTERNS) {
    if (re.test(text)) return "error"
  }
  for (const re of WARN_PATTERNS) {
    if (re.test(text)) return "warn"
  }
  for (const re of DEBUG_PATTERNS) {
    if (re.test(text)) return "debug"
  }
  for (const re of INFO_PATTERNS) {
    if (re.test(text)) return "info"
  }
  return "info"
}

// ---------------------------------------------------------------------------
// Structured logs (JSON / logfmt) — pure helpers, exported for tests
// ---------------------------------------------------------------------------

export interface StructuredLogField {
  key: string
  value: string
}

export interface StructuredLogLine {
  format: "json" | "logfmt"
  message: string | null
  fields: Array<StructuredLogField>
}

const MESSAGE_KEYS = ["msg", "message", "@message"]
const LEVEL_KEYS = ["level", "lvl", "severity", "levelname", "loglevel"]

const LOGFMT_PAIR_RE = /([\w.-]+)=("(?:[^"\\]|\\.)*"|[^\s"]*)/g
const LOGFMT_LINE_RE =
  /^\s*[\w.-]+=(?:"(?:[^"\\]|\\.)*"|[^\s"]*)(?:\s+[\w.-]+=(?:"(?:[^"\\]|\\.)*"|[^\s"]*))*\s*$/

function stringifyStructuredValue(value: unknown): string {
  if (value === null) return "null"
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value)
  }
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function levelFromStructured(
  structured: StructuredLogLine
): LogSeverity | null {
  for (const field of structured.fields) {
    if (!LEVEL_KEYS.includes(field.key.toLowerCase())) continue
    switch (field.value.trim().toLowerCase()) {
      case "trace":
      case "debug":
        return "debug"
      case "warn":
      case "warning":
        return "warn"
      case "err":
      case "error":
      case "fatal":
      case "critical":
      case "crit":
      case "alert":
      case "emergency":
      case "panic":
        return "error"
      case "info":
      case "notice":
      case "information":
        return "info"
    }
  }
  return null
}

/**
 * Parses a log line as structured data — a JSON object or a logfmt
 * (`key=value key2="value 2"`) line. Returns null for plain text.
 * A recognised `msg`/`message` key becomes `message`; everything else
 * (including `level`) is returned as ordered fields.
 */
export function parseStructuredLine(text: string): StructuredLogLine | null {
  const trimmed = text.trim()
  if (trimmed.length < 3) return null

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed)
      ) {
        const fields: Array<StructuredLogField> = []
        let message: string | null = null
        for (const [key, value] of Object.entries(
          parsed as Record<string, unknown>
        )) {
          if (
            message === null &&
            typeof value === "string" &&
            MESSAGE_KEYS.includes(key.toLowerCase())
          ) {
            message = value
            continue
          }
          fields.push({ key, value: stringifyStructuredValue(value) })
        }
        if (message === null && fields.length === 0) return null
        return { format: "json", message, fields }
      }
    } catch {
      // not valid JSON — fall through to logfmt
    }
  }

  if (LOGFMT_LINE_RE.test(text)) {
    const fields: Array<StructuredLogField> = []
    let message: string | null = null
    LOGFMT_PAIR_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = LOGFMT_PAIR_RE.exec(text)) !== null) {
      const key = match[1]
      let value = match[2]
      if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        try {
          value = JSON.parse(value) as string
        } catch {
          value = value.slice(1, -1)
        }
      }
      if (message === null && MESSAGE_KEYS.includes(key.toLowerCase())) {
        message = value
        continue
      }
      fields.push({ key, value })
    }
    // Require ≥2 tokens so a stray "FOO=bar" env echo isn't parsed as structured.
    if (fields.length + (message === null ? 0 : 1) < 2) return null
    return { format: "logfmt", message, fields }
  }

  return null
}

export function lineLevel(line: LogLine): LogSeverity {
  return line.request
    ? line.request.status >= 500
      ? "error"
      : line.request.status >= 400
        ? "warn"
        : "info"
    : detectLevel(line.text)
}

/**
 * Applies a level filter to a list of lines.
 * "all" is a no-op.
 */
export function filterByLevel(
  lines: ReadonlyArray<LogLine>,
  level: LogLevel
): Array<LogLine> {
  if (level === "all") return lines as Array<LogLine>
  return lines.filter((l) => lineLevel(l) === level)
}

/**
 * Applies a case-insensitive text filter to a list of lines.
 * Empty query is a no-op.
 */
export function filterBySearch(
  lines: ReadonlyArray<LogLine>,
  query: string
): Array<LogLine> {
  const q = query.trim().toLowerCase()
  if (!q) return lines as Array<LogLine>
  return lines.filter((l) => l.text.toLowerCase().includes(q))
}

// ---------------------------------------------------------------------------
// Parsing helper — attempts JSON {t, line} envelope; falls back to raw text
// ---------------------------------------------------------------------------

type ParsedLogLine = LogLine & { _raw: string }

interface FastCgiChunk {
  requestId: string | null
  payload: string
  complete: boolean
}

interface PendingFastCgiChunk {
  requestId: string | null
  envelope: ParsedLogLine
  payload: string
}

function parseLineEnvelope(raw: string, fallbackT: number): ParsedLogLine {
  if (raw.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        "line" in parsed &&
        typeof (parsed as Record<string, unknown>)["line"] === "string"
      ) {
        const obj = parsed as Record<string, unknown>
        const t = typeof obj["t"] === "number" ? obj["t"] : fallbackT
        const stream =
          obj["stream"] === "stdout" || obj["stream"] === "stderr"
            ? obj["stream"]
            : undefined
        const request =
          obj.kind === "request" &&
          typeof obj.method === "string" &&
          typeof obj.host === "string" &&
          typeof obj.path === "string" &&
          typeof obj.status === "number" &&
          typeof obj.durationMs === "number" &&
          typeof obj.size === "number" &&
          typeof obj.requestId === "string"
            ? {
                method: obj.method,
                host: obj.host,
                path: obj.path,
                status: obj.status,
                durationMs: obj.durationMs,
                size: obj.size,
                requestId: obj.requestId,
              }
            : undefined
        return {
          id: 0,
          text: obj["line"] as string,
          t,
          stream,
          request,
          _raw: raw,
        }
      }
    } catch {
      // not JSON — fall through
    }
  }
  return { id: 0, text: raw, t: fallbackT, _raw: raw }
}

const FASTCGI_STDERR_MARKER = 'FastCGI sent in stderr: "'
const FASTCGI_STDERR_SUFFIX = '" while '
const PHP_MESSAGE_SPLIT_RE = /;\s*PHP message:\s*/g

function parseFastCgiChunk(text: string): FastCgiChunk | null {
  const markerIndex = text.indexOf(FASTCGI_STDERR_MARKER)
  if (markerIndex === -1) return null

  const payloadStart = markerIndex + FASTCGI_STDERR_MARKER.length
  const suffixIndex = text.lastIndexOf(FASTCGI_STDERR_SUFFIX)
  const complete = suffixIndex > payloadStart
  const payloadEnd = complete ? suffixIndex : text.length
  const payload = text.slice(payloadStart, payloadEnd)

  if (payload.trim().length === 0) return null

  const requestMatch = /\*(\d+)\s+$/.exec(text.slice(0, markerIndex))
  return {
    requestId: requestMatch?.[1] ?? null,
    payload,
    complete,
  }
}

function splitPhpMessages(
  text: string,
  options?: { allowLeadingText?: boolean }
): Array<string> | null {
  const payloadText = text.trim()
  if (
    !payloadText.includes("PHP message:") ||
    (!options?.allowLeadingText && !payloadText.startsWith("PHP message:"))
  ) {
    return null
  }

  const payload = payloadText.replace(/^PHP message:\s*/, "")
  const messages = payload
    .split(PHP_MESSAGE_SPLIT_RE)
    .map((part) => part.trim().replace(/;$/, "").trim())
    .filter(Boolean)

  if (messages.length === 0) return null
  return messages.map((message) => `PHP ${message}`)
}

function expandFastCgiPayload(
  envelope: ParsedLogLine,
  payload: string
): Array<ParsedLogLine> {
  return (
    splitPhpMessages(payload, { allowLeadingText: true }) ?? [envelope.text]
  ).map((text) => ({
    ...envelope,
    text,
  }))
}

function expandPlainLogEnvelope(envelope: ParsedLogLine): Array<ParsedLogLine> {
  return (splitPhpMessages(envelope.text) ?? [envelope.text]).map((text) => ({
    ...envelope,
    text,
  }))
}

function canAppendFastCgiChunk(
  pending: PendingFastCgiChunk,
  chunk: FastCgiChunk
): boolean {
  return (
    pending.requestId !== null &&
    chunk.requestId !== null &&
    pending.requestId === chunk.requestId
  )
}

export function createLogEntryNormalizer(): {
  append: (raw: string, fallbackT: number) => Array<ParsedLogLine>
  flush: () => Array<ParsedLogLine>
} {
  let pendingFastCgi: PendingFastCgiChunk | null = null

  const flush = (): Array<ParsedLogLine> => {
    if (!pendingFastCgi) return []
    const pending = pendingFastCgi
    pendingFastCgi = null
    return expandFastCgiPayload(pending.envelope, pending.payload)
  }

  return {
    append(raw: string, fallbackT: number): Array<ParsedLogLine> {
      const envelope = parseLineEnvelope(raw, fallbackT)
      if (envelope.request) return [...flush(), envelope]
      const chunk = parseFastCgiChunk(envelope.text)

      if (!chunk) {
        return [...flush(), ...expandPlainLogEnvelope(envelope)]
      }

      if (pendingFastCgi && canAppendFastCgiChunk(pendingFastCgi, chunk)) {
        pendingFastCgi.payload += chunk.payload
        if (!chunk.complete) return []

        const pending = pendingFastCgi
        pendingFastCgi = null
        return expandFastCgiPayload(pending.envelope, pending.payload)
      }

      const flushed = flush()
      if (!chunk.complete) {
        pendingFastCgi = {
          requestId: chunk.requestId,
          envelope,
          payload: chunk.payload,
        }
        return flushed
      }

      return [...flushed, ...expandFastCgiPayload(envelope, chunk.payload)]
    },

    flush,
  }
}

function parseStatelessLogEnvelope(
  envelope: ParsedLogLine
): Array<ParsedLogLine> {
  const chunk = parseFastCgiChunk(envelope.text)
  if (chunk) {
    return (
      splitPhpMessages(chunk.payload, { allowLeadingText: true }) ?? [
        envelope.text,
      ]
    ).map((text) => ({
      ...envelope,
      text,
    }))
  }

  return expandPlainLogEnvelope(envelope)
}

export function parseLogEntries(
  raw: string,
  fallbackT: number
): Array<ParsedLogLine> {
  return parseStatelessLogEnvelope(parseLineEnvelope(raw, fallbackT))
}

// ---------------------------------------------------------------------------
// Source selection — isolate which resource/endpoint from parse/filter
// ---------------------------------------------------------------------------

export type LogSource =
  | {
      kind: "app"
      resourceId: string
      buildId?: string
      archiveOnly?: boolean
      containerId?: string
      runtimeSource?: RuntimeLogSource
    }
  | { kind: "database"; resourceId: string }
  | { kind: "service"; resourceId: string; containerIndex?: number }

export type ResolvedLogSource = (
  { ssePath: string; wsPath?: never } | { wsPath: string; ssePath?: never }
) & {
  snapshot:
    { type: "archive"; path: string } | { type: "runtime"; path: string }
}

function isAppBuildSource(
  source: LogSource
): source is Extract<LogSource, { kind: "app" }> & { buildId: string } {
  return (
    source.kind === "app" &&
    typeof source.buildId === "string" &&
    source.buildId.length > 0 &&
    source.buildId !== "latest"
  )
}

/**
 * Maps a log source to the live stream path and the HTTP snapshot/archive
 * fallback used by the same viewer for apps, databases, and services.
 */
export function resolveLogSource(source: LogSource): ResolvedLogSource {
  if (source.kind === "app" && isAppBuildSource(source)) {
    return {
      wsPath: `/ws/apps/${source.resourceId}/build/${source.buildId}`,
      snapshot: {
        type: "archive",
        path: `/apps/${source.resourceId}/logs?buildId=${encodeURIComponent(source.buildId)}`,
      },
    }
  }

  if (source.kind === "database") {
    return {
      wsPath: `/ws/databases/${source.resourceId}/logs`,
      snapshot: {
        type: "runtime",
        path: `/databases/${source.resourceId}/logs`,
      },
    }
  }

  if (source.kind === "service") {
    const index = source.containerIndex ?? 0
    const query = `?container=${index}`
    return {
      wsPath: `/ws/services/${source.resourceId}/logs${query}`,
      snapshot: {
        type: "runtime",
        path: `/services/${source.resourceId}/logs${query}`,
      },
    }
  }

  const params = new URLSearchParams()
  if (source.containerId) params.set("container", source.containerId)
  if (source.runtimeSource && source.runtimeSource !== "app")
    params.set("source", source.runtimeSource)
  const query = params.size ? `?${params}` : ""
  return {
    ssePath: `/apps/${source.resourceId}/runtime-logs/stream${query}`,
    snapshot: {
      type: "runtime",
      path: `/apps/${source.resourceId}/runtime-logs${query}`,
    },
  }
}

export interface LogProvenance {
  containers: Array<{ id: string; name: string; index: number }>
  index: number
}

export interface RuntimeLogSnapshot {
  containers?: LogProvenance["containers"]
  index?: number
  lines: Array<{
    t: number
    line: string
    stream?: "stdout" | "stderr"
  }>
  containerFound?: boolean
}

export type RuntimeSnapshotFallback =
  | { kind: "empty-runtime" }
  | { kind: "lines"; lines: Array<string>; provenance?: LogProvenance }

/**
 * Turns a runtime-log HTTP payload (app, database, or service) into the same
 * envelope lines the live stream feeds into parseLogEntries.
 */
export function runtimeSnapshotToFallback(
  data: RuntimeLogSnapshot
): RuntimeSnapshotFallback {
  if (data.containerFound === false && data.lines.length === 0) {
    return { kind: "empty-runtime" }
  }
  return {
    kind: "lines",
    lines: data.lines.map((entry) => JSON.stringify(entry)),
  }
}

// ---------------------------------------------------------------------------
// useLogStream
// ---------------------------------------------------------------------------

export interface UseLogStreamOptions {
  source: LogSource
  /** Maximum number of lines retained in memory. Defaults to ABSOLUTE_MAX_LINES. */
  maxLines?: number
}

export type LogStreamStatus = "connecting" | "live" | "snapshot" | "error"

export interface UseLogStreamResult {
  provenance: LogProvenance | null
  lines: Array<LogLine>
  connected: boolean
  status: LogStreamStatus
  snapshotLoadedAt: number | null
  lastLineAt: number | null
  retry: () => void
  error: string | null
}

function loadFailedMessage(status?: number): string {
  if (typeof status === "number") {
    return i18n.t("apps:logs.loadFailedStatus", { status })
  }
  return i18n.t("apps:logs.loadFailed")
}

async function loadArchivedBuildLogs(
  path: string
): Promise<RuntimeSnapshotFallback> {
  const res = await fetch(`${apiBaseUrl()}${path}`, { credentials: "include" })
  if (!res.ok) throw new Error(loadFailedMessage(res.status))
  const text = await res.text()
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0)
  return { kind: "lines", lines }
}

async function loadRuntimeSnapshot(
  path: string
): Promise<RuntimeSnapshotFallback> {
  const data = await apiFetch<RuntimeLogSnapshot>(path)
  const result = runtimeSnapshotToFallback(data)
  if (result.kind === "lines" && data.containers && data.index !== undefined) {
    result.provenance = { containers: data.containers, index: data.index }
  }
  return result
}

function controlMessageKind(text: string): "missing" | "ping" | "ignore" | null {
  if (!text.startsWith("{")) return null
  try {
    const parsed: unknown = JSON.parse(text)
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      return null
    }
    const obj = parsed as Record<string, unknown>
    if (typeof obj.line === "string") return null
    if (obj.type === "ping") return "ping"
    if (obj.type === "runtime.missing") return "missing"
    if (typeof obj.type === "string") return "ignore"
    return null
  } catch {
    return null
  }
}

// Runtime streams send their tail again after reconnecting. The combined view
// replays HTTP requests and container output independently. Match occurrences
// so two identical writes in the same millisecond can both survive.
function replayFilter(previous: Array<LogLine>) {
  if (!previous.length) return null
  const oldest = new Map<boolean, number>()
  const counts = new Map<string, number>()
  const key = (entry: LogLine) =>
    JSON.stringify([
      entry.t,
      entry.stream,
      entry.request?.requestId,
      entry.rawText ?? entry.text,
    ])
  for (const entry of previous) {
    if (entry.t === undefined) continue
    const request = Boolean(entry.request)
    oldest.set(request, Math.min(entry.t, oldest.get(request) ?? Infinity))
    const id = key(entry)
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return (entry: LogLine) => {
    // Skip the prefix already trimmed from the viewer, but allow a new
    // request within the replay window even if completions arrived out of order.
    if (!counts.size || entry.t === undefined) return true
    const start = oldest.get(Boolean(entry.request))
    if (start === undefined) return true
    if (entry.t < start) return false
    const id = key(entry)
    const count = counts.get(id)
    if (!count) return true
    if (count === 1) counts.delete(id)
    else counts.set(id, count - 1)
    return false
  }
}

export function useLogStream({
  source,
  maxLines,
}: UseLogStreamOptions): UseLogStreamResult {
  const cap = Math.min(maxLines ?? ABSOLUTE_MAX_LINES, ABSOLUTE_MAX_LINES)
  const resolved = resolveLogSource(source)
  const sseEnabled = useSseEnabled()
  const suspended = Boolean(resolved.ssePath) && !sseEnabled
  const archiveOnly = source.kind === "app" && Boolean(source.archiveOnly)
  const isBuild = isAppBuildSource(source)

  const [provenance, setProvenance] = React.useState<LogProvenance | null>(null)
  const [lines, renderLines] = React.useState<Array<LogLine>>([])
  // Snapshot and live events can arrive before React commits the previous
  // batch. Always resume from the last accepted line, even in that interval.
  const retained = React.useRef(lines)
  const accept = React.useRef<ReturnType<typeof replayFilter>>(null)
  const setLines = React.useCallback((next: Array<LogLine>) => {
    retained.current = next
    renderLines(next)
  }, [])
  const [status, setStatus] = React.useState<LogStreamStatus>("connecting")
  const [snapshotLoadedAt, setSnapshotLoadedAt] = React.useState<number | null>(
    null
  )
  const [lastLineAt, setLastLineAt] = React.useState<number | null>(null)
  const [attempt, setAttempt] = React.useState(0)
  const retry = React.useCallback(() => {
    setStatus("connecting")
    setError(null)
    setAttempt((value) => value + 1)
  }, [])
  const [error, setError] = React.useState<string | null>(null)
  // Monotonic IDs keep unread counts valid across retention trims and retries.
  const counterRef = React.useRef(0)
  const normalizerRef = React.useRef(createLogEntryNormalizer())

  const appendParsedEntries = React.useCallback(
    (parsedEntries: Array<ParsedLogLine>) => {
      const fresh = accept.current
        ? parsedEntries.filter(accept.current)
        : parsedEntries
      if (fresh.length === 0) return
      const timestamp = fresh[fresh.length - 1].t
      setLastLineAt(
        typeof timestamp === "number" && Number.isFinite(timestamp)
          ? timestamp
          : Date.now()
      )
      const entries = fresh.map((parsed) => {
        const text = parsed.request ? parsed.text : parsed.text.replace(SGR, "")
        return {
          ...parsed,
          ...(text !== parsed.text ? { rawText: parsed.text, text } : {}),
          id: ++counterRef.current,
        }
      })
      const next = [...retained.current, ...entries]
      setLines(next.length > cap ? next.slice(next.length - cap) : next)
    },
    [cap, setLines]
  )

  const appendLine = React.useCallback(
    (raw: string) => {
      appendParsedEntries(normalizerRef.current.append(raw, Date.now()))
    },
    [appendParsedEntries]
  )

  const flushPendingLines = React.useCallback(() => {
    appendParsedEntries(normalizerRef.current.flush())
  }, [appendParsedEntries])

  // When maxLines changes (user picks a smaller volume), trim existing lines
  React.useEffect(() => {
    const prev = retained.current
    if (prev.length > cap) setLines(prev.slice(prev.length - cap))
  }, [cap, setLines])

  // Only a different source can invalidate the displayed runtime history.
  const resetAttempt = isBuild ? attempt : 0
  React.useEffect(() => {
    accept.current = null
    setLines([])
    setProvenance(null)
    setError(null)
    setStatus("connecting")
    setSnapshotLoadedAt(null)
    setLastLineAt(null)
    normalizerRef.current = createLogEntryNormalizer()
  }, [
    resolved.ssePath,
    resolved.wsPath,
    resolved.snapshot.path,
    resolved.snapshot.type,
    archiveOnly,
    isBuild,
    resetAttempt,
    setLines,
  ])

  React.useEffect(() => {
    if (suspended) {
      setStatus("connecting")
      return
    }

    let cancelled = false
    let connection: WebSocket | EventSource | undefined
    let retriedAfterSnapshot = false
    let fallbackTriggered = false
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null
    let connectionTimer: ReturnType<typeof setTimeout> | null = null

    function beginReplay() {
      normalizerRef.current = createLogEntryNormalizer()
      if (isBuild) {
        setLines([])
        return
      }
      // Respect the same one-hour HTTP history limit after a long suspension.
      const cutoff = Date.now() - 60 * 60 * 1000
      const kept = retained.current.filter(
        (line) => !line.request || (line.t ?? 0) > cutoff
      )
      if (kept.length !== retained.current.length) {
        setLines(kept)
        setLastLineAt(kept.at(-1)?.t ?? null)
      }
      accept.current = replayFilter(kept)
    }

    const loadSnapshot = async (): Promise<void> => {
      try {
        const result = await (resolved.snapshot.type === "archive"
          ? loadArchivedBuildLogs(resolved.snapshot.path)
          : loadRuntimeSnapshot(resolved.snapshot.path))
        if (cancelled) return
        if (result.kind === "empty-runtime") {
          setError(i18n.t("apps:logs.noRuntimeContainer"))
          setStatus("error")
          return
        }
        setProvenance(result.provenance ?? null)
        beginReplay()
        for (const raw of result.lines) appendLine(raw)
        flushPendingLines()
        setSnapshotLoadedAt(Date.now())
        setStatus("snapshot")
        setError(null)
        // A rejected live handshake cannot refresh an expired cookie. The
        // snapshot goes through apiFetch, so retry once after it succeeds.
        if (!isBuild && !retriedAfterSnapshot) {
          retriedAfterSnapshot = true
          connect()
        }
      } catch (err: unknown) {
        if (cancelled) return
        setError(err instanceof Error ? err.message : loadFailedMessage())
        setStatus("error")
      }
    }

    function disconnect() {
      if (connectionTimer) clearTimeout(connectionTimer)
      if (!connection) return
      connection.onopen = null
      connection.onmessage = null
      connection.onerror = null
      if ("onclose" in connection) connection.onclose = null
      connection.close()
      connection = undefined
    }

    const scheduleFallback = (): void => {
      if (cancelled || fallbackTriggered) return
      fallbackTriggered = true
      disconnect()
      flushPendingLines()
      setStatus("connecting")
      // Finished builds may persist their archive just after the socket closes.
      fallbackTimer = setTimeout(() => {
        fallbackTimer = null
        void loadSnapshot()
      }, 1_000)
    }

    function connect() {
      fallbackTriggered = false
      try {
        const live = resolved.ssePath
          ? new EventSource(`${apiBaseUrl()}${resolved.ssePath}`, {
              withCredentials: true,
            })
          : new WebSocket(`${apiWebSocketBaseUrl()}${resolved.wsPath}`)
        connection = live
        connectionTimer = setTimeout(scheduleFallback, 10_000)
        live.onopen = () => {
          if (cancelled) return
          if (connectionTimer) clearTimeout(connectionTimer)
          if (!isBuild) {
            if (resolved.ssePath) retriedAfterSnapshot = false
            beginReplay()
            setSnapshotLoadedAt(null)
          }
          setStatus("live")
          setError(null)
        }
        live.onmessage = (ev: MessageEvent<string>) => {
          if (cancelled) return
          const text = typeof ev.data === "string" ? ev.data : String(ev.data)
          if (text.startsWith("{")) {
            try {
              const message = JSON.parse(text) as Partial<LogProvenance> & {
                type?: string
              }
              if (
                message.type === "runtime.source" &&
                Array.isArray(message.containers) &&
                typeof message.index === "number"
              ) {
                const containers = message.containers.filter(
                  (container) =>
                    typeof container.id === "string" &&
                    typeof container.name === "string" &&
                    Number.isInteger(container.index)
                )
                setProvenance({ containers, index: message.index })
                return
              }
            } catch {
              /* A non-JSON log line is handled by the normalizer. */
            }
          }
          const control = controlMessageKind(text)
          if (control === "ping") {
            // These are application messages, not native WebSocket pings.
            // The API closes the log stream after two unanswered heartbeats.
            if ("send" in live && live.readyState === WebSocket.OPEN) {
              live.send(JSON.stringify({ type: "pong" }))
              retriedAfterSnapshot = false
            }
            return
          }
          if (control === "missing") {
            disconnect()
            setError(i18n.t("apps:logs.noRuntimeContainer"))
            setStatus("error")
            return
          }
          if (control === "ignore") return
          setStatus("live")
          setError(null)
          appendLine(text)
        }
        if ("onclose" in live) {
          live.onerror = scheduleFallback
          live.onclose = scheduleFallback
        } else {
          live.onerror = () => {
            // EventSource reopens a dropped stream unless permanently closed.
            if (live.readyState === EventSource.CLOSED) scheduleFallback()
            else setStatus("connecting")
          }
        }
      } catch {
        scheduleFallback()
      }
    }

    if (archiveOnly && isBuild) void loadSnapshot()
    else connect()

    return () => {
      cancelled = true
      if (fallbackTimer) clearTimeout(fallbackTimer)
      disconnect()
    }
  }, [
    suspended,
    resolved.ssePath,
    resolved.wsPath,
    resolved.snapshot.path,
    resolved.snapshot.type,
    archiveOnly,
    isBuild,
    appendLine,
    flushPendingLines,
    setLines,
    attempt,
  ])

  return {
    provenance,
    lines,
    connected: status === "live",
    status,
    snapshotLoadedAt,
    lastLineAt,
    retry,
    error,
  }
}
