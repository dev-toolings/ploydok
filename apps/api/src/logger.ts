// SPDX-License-Identifier: AGPL-3.0-only
import pino, { type Logger, type LoggerOptions, type SerializerFn } from "pino"
import { env } from "./env"

const isProd = env.NODE_ENV === "prod"
const isTest = env.NODE_ENV === "test"

const level =
  Bun.env["LOG_LEVEL"] ?? (isTest ? "silent" : isProd ? "info" : "debug")

/** Exported so a test can prove the list, not believe it. */
export const LOG_REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  "req.headers['x-csrf-token']",
  "authorization",
  "*.authorization",
  "cookie",
  "*.cookie",
  "password",
  "*.password",
  "token",
  "*.token",
  "secret",
  "*.secret",
  "apiKey",
  "*.apiKey",
  "api_key",
  "*.api_key",
] as const

export const LOG_REDACT_CENSOR = "[REDACTED]"

const serializeError: SerializerFn = (value) =>
  value instanceof Error ? pino.stdSerializers.err(value) : value

export const LOG_SERIALIZERS: NonNullable<LoggerOptions["serializers"]> = {
  err: pino.stdSerializers.err,
  error: serializeError,
  pubErr: serializeError,
}

const options: LoggerOptions = {
  level,
  base: { env: env.NODE_ENV },
  // epochTime permet à pino-pretty de formater via `translateTime`.
  timestamp: pino.stdTimeFunctions.epochTime,
  serializers: LOG_SERIALIZERS,
  redact: {
    paths: [...LOG_REDACT_PATHS],
    censor: LOG_REDACT_CENSOR,
  },
}

const noColor = Bun.env["NO_COLOR"] !== undefined

// Pretty output in dev — JSON lines in prod (ingestable by Loki/Datadog/etc.).
export const logger: Logger =
  isProd || isTest
    ? pino(options)
    : pino({
        ...options,
        transport: {
          // File URL: pino resolves it for the worker. A bare relative path
          // would be resolved against pino's own directory.
          target: new URL("./log-pretty.ts", import.meta.url).href,
          options: {
            // Forced: `make dev` pipes stdout into a prefixer, so pino-pretty
            // never sees a TTY and would silently drop colors.
            colorize: !noColor,
            translateTime: "HH:MM:ss.l",
            ignore: "pid,hostname,env,name",
          },
        },
      })

export function childLogger(
  name: string,
  bindings: Record<string, unknown> = {}
): Logger {
  return logger.child({ name, ...bindings })
}
