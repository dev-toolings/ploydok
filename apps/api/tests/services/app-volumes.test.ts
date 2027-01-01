// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, expect, it, mock, spyOn } from "bun:test"
import * as singletonsMod from "../../src/debug/singletons"
import { purgeAppVolumeRoot } from "../../src/services/app-volumes"

afterEach(() => {
  mock.restore()
})

// Same id as in the agent's allowlist test: both sides must agree on the name.
it("names the Compose volume directory as the agent expects it", async () => {
  const appPurge = mock(async (_req: unknown) => ({}))
  spyOn(singletonsMod, "getSharedAgent").mockReturnValue({ appPurge } as any)
  await purgeAppVolumeRoot({ id: "V1_-x__9", slug: "shop" })
  expect(appPurge.mock.calls).toEqual([[{
    appId: "V1_-x__9",
    volumeId: "",
    composeDirectory: "tmp-shop-V1--x-9",
  }]])
})
