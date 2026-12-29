// SPDX-License-Identifier: AGPL-3.0-only
// Run before loading the API module graph. Several workers open Redis clients
// at import time, before the migration lock is acquired in index.ts.
import { createRedis } from "@ploydok/db"
import postgres from "postgres"
import { waitForDependency } from "./boot-dependencies"
import { env } from "./env"

async function checkPostgres() {
  const sql = postgres(env.DATABASE_URL, { max: 1, connect_timeout: 2 })
  try {
    await sql`SELECT 1`
  } finally {
    await sql.end({ timeout: 0 })
  }
}

async function checkRedis() {
  const redis = createRedis(env.REDIS_URL)
  try {
    // The worker client reconnects indefinitely. Keep this probe single-shot.
    const reply = await Promise.race([
      redis.ping(),
      new Promise<never>((_, reject) => redis.once("error", reject)),
    ])
    if (reply !== "PONG") throw new Error("unexpected Redis response")
  } finally {
    redis.disconnect()
  }
}

await Promise.all([
  waitForDependency("postgres", checkPostgres),
  waitForDependency("redis", checkRedis),
])
