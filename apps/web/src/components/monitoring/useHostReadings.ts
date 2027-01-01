// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslation } from "react-i18next"
import { useDateFormat } from "../../lib/time-zone"
import { hostUsage } from "./surface"
import type { HostStats } from "../../lib/host-stats"

// Both views use the same sample and the same denominator. Device capacity
// and configured memory describe the hardware, not the space Linux can use.
export function useHostReadings(data?: HostStats) {
  const { t, i18n } = useTranslation("monitoring")
  const clock = useDateFormat()
  if (!data) return null
  const fmt = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 })
  const usage = (pct: number | null) => {
    if (pct === null || !Number.isFinite(pct)) return null
    const style = hostUsage(pct, 1)
    return { ...style, label: fmt.format(Number(style.label)) + "%" }
  }

  function capacity(
    used: number,
    total: number,
    available: number,
    configured: number | undefined,
    kind: "memory" | "disk"
  ) {
    if (!total) return { usage: null, hint: t("common:unavailable") }
    const unit = total < 1024 ** 3 ? t("host.mib") : t("host.gib")
    const divisor = total < 1024 ** 3 ? 1024 ** 2 : 1024 ** 3
    const amount = (bytes: number) => fmt.format(bytes / divisor)
    return {
      usage: usage((used / total) * 100),
      hint: t("host.usedOf", {
        used: amount(used),
        total: amount(total),
        unit,
      }),
      available: t("host.available", { value: amount(available), unit }),
      configured:
        configured && configured >= total
          ? t(kind === "memory" ? "host.configured" : "host.device", {
              value: amount(configured),
              unit,
            })
          : undefined,
    }
  }

  /** What the containers do not explain: Linux and the Docker engine. */
  function memorySplit(stats: HostStats): string | undefined {
    const { mem_platform_bytes: platform, mem_apps_bytes: apps } = stats
    if (platform == null || apps == null) return undefined
    // The containers are read less often than the host: a large one that just
    // stopped would count twice. The next reading is right again.
    const system = stats.mem_used_bytes - platform - apps
    if (system < 0) return undefined
    const amount = (bytes: number) =>
      bytes < 1024 ** 3
        ? `${fmt.format(Math.round(bytes / 1024 ** 2))} ${t("host.mib")}`
        : `${fmt.format(bytes / 1024 ** 3)} ${t("host.gib")}`
    return t("host.memorySplit", {
      platform: amount(platform),
      apps: amount(apps),
      system: amount(system),
    })
  }

  return {
    updated: t("host.sampled", { time: clock.time(data.fetched_at) }),
    cpu: {
      usage: usage(
        data.cpu_count > 0 && !data.error.includes("cpu:")
          ? data.cpu_percent
          : null
      ),
      hint:
        data.cpu_count > 0
          ? t("host.processors", { count: data.cpu_count })
          : t("common:unavailable"),
      load: t("host.loadMinute", {
        value: data.load_1.toLocaleString(i18n.language, {
          maximumFractionDigits: 2,
        }),
      }),
    },
    memory: {
      ...capacity(
        data.mem_used_bytes,
        data.mem_total_bytes,
        data.mem_available_bytes,
        data.mem_configured_bytes,
        "memory"
      ),
      split: memorySplit(data),
    },
    disk: capacity(
      data.disk_used_bytes,
      data.disk_total_bytes,
      data.disk_free_bytes,
      data.disk_device_bytes,
      "disk"
    ),
  }
}
