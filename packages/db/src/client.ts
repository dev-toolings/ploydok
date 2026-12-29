// SPDX-License-Identifier: AGPL-3.0-only
import postgres from "postgres"
import { drizzle } from "drizzle-orm/postgres-js"
import Redis from "ioredis"
import * as schema from "./schema"

export type Db = ReturnType<typeof createDb>

export function createDb(url: string): ReturnType<typeof drizzle<typeof schema>> {
  const sql = postgres(url, { max: 10, idle_timeout: 30 })
  const db = drizzle(sql, { schema })
  // Drizzle disables postgres.js date serialization because typed columns already
  // send strings. A Date inside a raw sql`` template then crashes the driver.
  for (const type of [1082, 1114, 1184]) {
    sql.options.serializers[type] = (value: unknown) =>
      value instanceof Date ? value.toISOString() : value
  }
  return db
}

export function createRedis(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: null })
}
