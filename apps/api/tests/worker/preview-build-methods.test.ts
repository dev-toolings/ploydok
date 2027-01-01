// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "bun:test"
import { previewBuildMethodRefusal } from "../../src/worker/preview-build-methods"

test("Railpack is no longer refused for preview deployments", () => {
  expect(previewBuildMethodRefusal("railpack")).toBeNull()
  expect(previewBuildMethodRefusal("nixpacks")).toBeNull()
  expect(previewBuildMethodRefusal("compose")).toBe(
    "Preview deployments do not support compose apps yet"
  )
})
