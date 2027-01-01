// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { and, eq } from "drizzle-orm"
import { nanoid } from "nanoid"
import { webhook_receipts } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { claimWebhookReceipt, markWebhookReceipt } from "@ploydok/db/queries"
import { makeTestDb, TEST_PG_URL } from "../helpers/db-helpers"

const skip = !TEST_PG_URL
if (skip) {
  console.log("[webhook-receipts.pg] PLOYDOK_TEST_PG_URL not set: skipping")
}

describe.skipIf(skip)("webhook receipts", () => {
  let db: Db
  let cleanup: () => Promise<void>

  beforeAll(async () => {
    ;({ db, cleanup } = await makeTestDb())
  })
  afterAll(async () => {
    await cleanup()
  })

  const receipt = () => ({
    provider: "github",
    deliveryId: `delivery-${nanoid()}`,
    event: "push",
  })

  it("grants a delivery id once, including to concurrent claims", async () => {
    const input = receipt()
    const claims = await Promise.all(
      Array.from({ length: 5 }, () => claimWebhookReceipt(db, input))
    )
    expect(claims.filter(Boolean)).toHaveLength(1)

    await markWebhookReceipt(db, { ...input, status: "processed" })
    expect(await claimWebhookReceipt(db, input)).toBe(false)
  })

  it("grants a failed delivery again and clears its error", async () => {
    const input = receipt()
    expect(await claimWebhookReceipt(db, input)).toBe(true)
    await markWebhookReceipt(db, { ...input, status: "failed", error: "boom" })

    expect(await claimWebhookReceipt(db, input)).toBe(true)
    const [row] = await db
      .select()
      .from(webhook_receipts)
      .where(
        and(
          eq(webhook_receipts.provider, input.provider),
          eq(webhook_receipts.delivery_id, input.deliveryId)
        )
      )
    expect(row).toMatchObject({ status: "received", error: null })
    expect(await claimWebhookReceipt(db, input)).toBe(false)
  })

  it("keeps the same delivery id apart between providers", async () => {
    const input = receipt()
    expect(await claimWebhookReceipt(db, input)).toBe(true)
    expect(
      await claimWebhookReceipt(db, { ...input, provider: "gitlab" })
    ).toBe(true)
  })
})
