// SPDX-License-Identifier: AGPL-3.0-only
import { CronExpressionParser } from "cron-parser"

/** The next `count` planned times strictly after `from`. Throws when invalid. */
export function nextOccurrences(
  expression: string,
  timezone: string,
  from: Date,
  count: number
): Date[] {
  const interval = CronExpressionParser.parse(expression, {
    currentDate: from,
    tz: timezone,
  })
  return Array.from({ length: count }, () => interval.next().toDate())
}

/** The last planned time at or before `now`. Throws when invalid. */
export function latestOccurrence(
  expression: string,
  timezone: string,
  now: Date
): Date {
  return CronExpressionParser.parse(expression, {
    currentDate: new Date(now.getTime() + 1),
    tz: timezone,
  })
    .prev()
    .toDate()
}

export interface IncidentState {
  incident_open: boolean
  failure_streak: number
  success_streak: number
}

/**
 * Opens after `failure_threshold` failures in a row, closes after
 * `recovery_threshold` successes in a row. Streaks stop at 100, the highest
 * accepted threshold.
 */
export function nextIncidentState(
  state: IncidentState & {
    failure_threshold: number
    recovery_threshold: number
  },
  failed: boolean
): IncidentState {
  if (failed) {
    const failure_streak = Math.min(state.failure_streak + 1, 100)
    return {
      incident_open:
        state.incident_open || failure_streak >= state.failure_threshold,
      failure_streak,
      success_streak: 0,
    }
  }
  const success_streak = Math.min(state.success_streak + 1, 100)
  return {
    incident_open:
      state.incident_open && success_streak < state.recovery_threshold,
    failure_streak: 0,
    success_streak,
  }
}
