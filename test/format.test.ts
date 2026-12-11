import assert from "node:assert/strict"
import { test } from "node:test"
import { formatMeter, formatUsage } from "../format.ts"
import type { ProviderUsageView } from "../format.ts"

const now = 1_800_000_000_000
const weekly = { label: "Weekly", usedPercent: 68, resetsAt: now + 28 * 60 * 60_000 }
const rolling = { label: "5-hour", usedPercent: 12, resetsAt: null }
const date = () => "Mon 09:00"

void test("the footer shows a countdown while the sidebar keeps the full local reset time", () => {
  const view: ProviderUsageView = {
    name: "OpenAI",
    state: "ready",
    snapshot: { updatedAt: now, windows: [rolling, weekly] },
  }
  const resetsAt = new Date(2026, 11, 15, 7, 43).getTime()
  view.snapshot = { updatedAt: now, windows: [rolling, { ...weekly, usedPercent: 12, resetsAt }] }
  const at = resetsAt - 92 * 60 * 60_000
  assert.equal(formatMeter(view, at), "Weekly: 12% used · Resets in 3d 20h")
  assert.equal(formatMeter(view, at, "compact"), "Weekly: 12% used")
  assert.equal(formatMeter(view, at, "sidebar"), "Weekly: 12% used\nResets: 2026-12-15 07:43 (in 3d 20h)")
  assert.match(formatUsage(view, now, true, date), /5-hour: 12% used · reset time unavailable/)
})

void test("no fabricated weekly value, reset time, or zero after reset", () => {
  const view: ProviderUsageView = { name: "OpenAI", state: "ready", snapshot: { updatedAt: now, windows: [weekly] } }
  assert.match(formatUsage(view, weekly.resetsAt, false, date), /68% used · awaiting refresh/)
  assert.equal(
    formatUsage({ name: "OpenAI", state: "unavailable", snapshot: null }, now),
    "OpenAI · weekly quota unavailable",
  )
  assert.match(
    formatUsage({ ...view, snapshot: { updatedAt: now, windows: [rolling] } }, now, true),
    /Weekly quota not reported/,
  )
  assert.equal(formatUsage({ ...view, name: null }, now), "")
})

void test("the displays keep the percentage without stale labels; an expired sidebar reset awaits refresh", () => {
  const view: ProviderUsageView = {
    name: "OpenAI",
    state: "stale",
    snapshot: { updatedAt: now, windows: [rolling, { ...weekly, retained: true }] },
  }
  assert.equal(formatMeter(view, now, "compact"), "Weekly: 68% used")
  assert.equal(formatMeter(view, weekly.resetsAt, "compact"), "Weekly: 68% used")
  assert.equal(formatMeter(view, weekly.resetsAt, "sidebar"), "Weekly: 68% used\nResets: awaiting refresh")
  assert.doesNotMatch(formatMeter(view, now), /stale|last known/)
  assert.doesNotMatch(formatMeter(view, now, "sidebar"), /stale|last known/)
  assert.equal(formatMeter({ state: "unavailable", snapshot: null }, now, "compact"), "weekly quota unavailable")
})
