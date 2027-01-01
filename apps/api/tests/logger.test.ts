// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import pino from "pino"
import { LOG_REDACT_CENSOR, LOG_REDACT_PATHS, LOG_SERIALIZERS } from "../src/logger"

function collect() {
  const lines: string[] = []
  const dest = {
    write(chunk: string) {
      lines.push(chunk)
    },
  }
  const log = pino(
    {
      serializers: LOG_SERIALIZERS,
      redact: { paths: [...LOG_REDACT_PATHS], censor: LOG_REDACT_CENSOR },
    },
    dest
  )
  return { log, lines }
}

describe("logger contract", () => {
  it("redacts secrets on the exported path list", () => {
    expect(LOG_REDACT_PATHS).toContain("password")
    expect(LOG_REDACT_PATHS).toContain("*.token")
    expect(LOG_REDACT_PATHS).toContain("authorization")
    expect(LOG_REDACT_PATHS).toContain("*.apiKey")
    expect(LOG_REDACT_PATHS).toContain("req.headers.authorization")

    const { log, lines } = collect()
    log.info(
      {
        password: "hunter2",
        authorization: "Bearer abc",
        apiKey: "k",
        nested: { token: "tok_live" },
      },
      "redact-check"
    )
    const row = JSON.parse(lines[0]!) as Record<string, unknown>
    expect(row.password).toBe(LOG_REDACT_CENSOR)
    expect(row.authorization).toBe(LOG_REDACT_CENSOR)
    expect(row.apiKey).toBe(LOG_REDACT_CENSOR)
    expect((row.nested as { token: string }).token).toBe(LOG_REDACT_CENSOR)
  })

  it("serializes Error values logged under error or pubErr", () => {
    const { log, lines } = collect()
    log.error({ error: new Error("boom") }, "with-error-key")
    log.warn({ pubErr: new Error("pub") }, "with-pubErr-key")
    log.error({ error: "plain" }, "string-error")

    const serialized = JSON.parse(lines[0]!) as {
      error: { type: string; message: string }
    }
    const published = JSON.parse(lines[1]!) as {
      pubErr: { type: string; message: string }
    }
    const plain = JSON.parse(lines[2]!) as { error: string }

    expect(serialized.error.type).toBe("Error")
    expect(serialized.error.message).toBe("boom")
    expect(published.pubErr.message).toBe("pub")
    expect(plain.error).toBe("plain")
  })
})
