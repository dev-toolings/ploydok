// SPDX-License-Identifier: AGPL-3.0-only

// BoardUI surfaces shared with the workspace dashboard: a 16px-radius panel
// card, and the white inset tile that sits inside it.
export const CARD = "flex min-w-0 flex-col rounded-2xl bg-panel p-4"
export const TILE =
  "flex min-w-0 flex-col rounded-[10px] bg-panel-inset p-3 shadow-[0_1px_1px_0_#0000000d] dark:shadow-[0_1px_1px_0_#00000024]"
export const ALERT =
  "rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"

// Host usage is a visual scale, independent of server notification settings.
const usageColors = {
  normal: { ring: "stroke-viz-400", bar: "bg-viz-400", text: "text-foreground" },
  warning: {
    ring: "stroke-orange-500",
    bar: "bg-orange-500",
    text: "text-orange-700 dark:text-orange-400",
  },
  critical: {
    ring: "stroke-red-500",
    bar: "bg-red-500",
    text: "text-red-700 dark:text-red-400",
  },
}

export function hostUsage(percent: number, precision: 0 | 1 = 0) {
  const clamped = Math.min(100, Math.max(0, percent))
  const tone = clamped >= 90 ? "critical" : clamped >= 75 ? "warning" : "normal"
  // Avoid a green 75% or an orange 90% just below a color boundary.
  const scale = 10 ** precision
  const label = (Math.floor(clamped * scale) / scale).toFixed(precision)
  return { percent: clamped, label, ...usageColors[tone] }
}
