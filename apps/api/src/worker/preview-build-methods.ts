// SPDX-License-Identifier: AGPL-3.0-only

// Build methods the preview deploy handler cannot build, with the error it
// raises. The PATCH /apps/:id route reads the same map to refuse enabling
// previews that could only ever fail.
const UNSUPPORTED_PREVIEW_BUILD_METHODS: Record<string, string> = {
  compose: "Preview deployments do not support compose apps yet",
  railpack:
    "Railpack previews are planned but not available in agent-only production",
}

export function previewBuildMethodRefusal(
  buildMethod: string | null | undefined
): string | null {
  if (!buildMethod) return null
  return UNSUPPORTED_PREVIEW_BUILD_METHODS[buildMethod] ?? null
}
