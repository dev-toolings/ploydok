// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { audit_log } from "@ploydok/db"
import { getLatestAnchor, insertAuditEntry } from "@ploydok/db/queries"
import { makeTestDb, TEST_PG_URL } from "../../helpers/db-helpers"
import { runAuditAnchor } from "../../../src/worker/jobs/audit-anchor"

describe.skipIf(!TEST_PG_URL)("runAuditAnchor", () => {
  it("anchors the last hashed entry when later rows have no hash", async () => {
    const { db } = await makeTestDb()
    const entry = {
      user_id: null,
      action: "anchor.test",
      target_type: "test",
      target_id: "t",
      metadata: "{}",
      created_at: new Date(),
    }
    const head = await insertAuditEntry(db, entry)
    await db.insert(audit_log).values(entry)

    const dir = await mkdtemp(join(tmpdir(), "ploydok-anchor-"))
    try {
      const anchorPath = join(dir, "anchors.log")
      const agent = {
        signAuditEntry: async () => ({
          signature: new Uint8Array(64),
          keyId: "k1",
        }),
      } as unknown as Parameters<typeof runAuditAnchor>[0]["agent"]

      expect(await runAuditAnchor({ db, agent, anchorPath })).toEqual({
        anchored: head.id,
      })
      expect(await getLatestAnchor(db)).toMatchObject({
        head_audit_id: head.id,
        head_hash: head.hash!,
      })
      expect(JSON.parse(await readFile(anchorPath, "utf8"))).toMatchObject({
        id: head.id,
        hash: head.hash,
      })

      // The job runs every hour: the next run appends to the same file.
      await runAuditAnchor({ db, agent, anchorPath })
      expect(
        (await readFile(anchorPath, "utf8")).trim().split("\n")
      ).toHaveLength(2)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
