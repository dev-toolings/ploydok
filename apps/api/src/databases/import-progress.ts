// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod"
import type { Agent } from "../agent"

// A managed container belongs to one database resource. Its cluster can
// include other databases restored alongside the template's default database.
// Return counters only, never SQL, database names, table names or client IDs.
const query = `WITH copies AS (
  SELECT bytes_processed, bytes_total, tuples_processed
  FROM pg_catalog.pg_stat_progress_copy WHERE command = 'COPY FROM'
), indexes AS (
  SELECT blocks_done, blocks_total
  FROM pg_catalog.pg_stat_progress_create_index WHERE command LIKE 'CREATE INDEX%'
)
SELECT pg_catalog.json_build_object(
  'copies', count(*),
  'bytes', coalesce(sum(bytes_processed), 0),
  'totalBytes', CASE WHEN min(bytes_total) > 0 THEN sum(bytes_total) END,
  'rows', coalesce(sum(tuples_processed), 0),
  'indexes', (SELECT count(*) FROM indexes),
  'blocks', (SELECT coalesce(sum(blocks_done), 0) FROM indexes),
  'totalBlocks', (SELECT CASE WHEN min(blocks_total) > 0 THEN sum(blocks_total) END FROM indexes)
) FROM copies`

const command = `exec env PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=2500 -c search_path=pg_catalog' PGCONNECT_TIMEOUT=2 psql -X -w -qAt -h /var/run/postgresql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "$1"`
const count = z.number().int().nonnegative().safe()
const sample = z
  .object({
    copies: count,
    bytes: count,
    totalBytes: count.positive().nullable(),
    rows: count,
    indexes: count,
    blocks: count,
    totalBlocks: count.positive().nullable(),
  })
  .strict()
type Sample = z.infer<typeof sample>

async function probe(
  agent: Pick<Agent, "containerExec">,
  containerId: string
): Promise<Sample> {
  const exec = agent.containerExec()
  const frames = exec.events[Symbol.asyncIterator]()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    exec.send({
      start: {
        containerId,
        cmd: ["sh", "-ec", command, "probe", query],
        user: "postgres",
        tty: false,
        rows: 0,
        cols: 0,
      },
    })
    async function read() {
      let output = ""
      for (;;) {
        const { done, value } = await frames.next()
        if (done) break
        if (value.stdout?.length) {
          output += Buffer.from(value.stdout).toString("utf8")
          if (output.length > 1024) break
        }
        if (value.exit) {
          if (value.exit.code !== 0) break
          return sample.parse(JSON.parse(output))
        }
      }
      throw new Error("PostgreSQL counters unavailable")
    }
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("PostgreSQL probe timed out")),
          6_000
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
    exec.close()
    await frames.return?.()
  }
}

// Multiple open dashboard tabs share the same bounded probe. Authorization
// stays in the route and runs on every request, including a cache hit.
const samples = new Map<string, Promise<Sample>>()

export function readImportProgress(
  agent: Pick<Agent, "containerExec">,
  containerId: string
) {
  const pending = samples.get(containerId)
  if (pending) return pending
  const next = probe(agent, containerId).finally(() => {
    setTimeout(() => samples.delete(containerId), 1000).unref()
  })
  samples.set(containerId, next)
  return next
}
