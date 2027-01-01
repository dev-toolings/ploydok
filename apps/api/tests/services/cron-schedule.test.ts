// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "bun:test"
import {
  latestOccurrence,
  nextIncidentState,
  nextOccurrences,
} from "../../src/services/cron-schedule"

test("plans in the job's time zone across a daylight saving change", () => {
  const runs = nextOccurrences(
    "0 3 * * *",
    "Europe/Paris",
    new Date("2026-03-27T12:00:00Z"),
    3
  )
  expect(runs.map((run) => run.toISOString())).toEqual([
    "2026-03-28T02:00:00.000Z",
    "2026-03-29T01:00:00.000Z",
    "2026-03-30T01:00:00.000Z",
  ])
})

test("an occurrence due exactly now is the latest one", () => {
  const now = new Date("2026-12-29T10:00:00.000Z")
  expect(latestOccurrence("0 * * * *", "UTC", now)).toEqual(now)
})

test("opens after N failures in a row and closes after M successes in a row", () => {
  const thresholds = { failure_threshold: 2, recovery_threshold: 2 }
  let state = { incident_open: false, failure_streak: 0, success_streak: 0 }
  const open = [true, false, true, true, false, true, false, false].map(
    (failed) => {
      state = nextIncidentState({ ...state, ...thresholds }, failed)
      return state.incident_open
    }
  )
  expect(open).toEqual([false, false, false, true, true, true, true, false])
})
