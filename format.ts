import type { UsageView, UsageWindow } from "./usage.ts"

export interface ProviderUsageView extends UsageView {
  name: string | null
}

function countdown(milliseconds: number) {
  const minutes = Math.ceil(milliseconds / 60_000)
  const days = Math.floor(minutes / (24 * 60))
  const hours = Math.floor(minutes / 60) % 24
  if (days) return hours ? `${days}d ${hours}h` : `${days}d`
  if (hours) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`
  return `${minutes}m`
}

function percentage(window: UsageWindow) {
  return `${window.label}: ${window.usedPercent}% used`
}

function formatWindow(
  window: UsageWindow,
  now: number,
  date: ((value: number) => string) | undefined,
  separator = " · ",
) {
  const meter = percentage(window)
  if (window.resetsAt === null) return `${meter}${separator}reset time unavailable`
  const remaining = window.resetsAt - now
  if (remaining <= 0) return `${meter}${separator}${separator === "\n" ? "Resets: " : ""}awaiting refresh`
  if (!date) return `${meter}${separator}Resets in ${countdown(remaining)}`
  return `${meter}${separator}Resets: ${date(window.resetsAt)} (in ${countdown(remaining)})`
}

function localDate(value: number) {
  const date = new Date(value)
  const pad = (part: number) => String(part).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function formatMeter(
  view: UsageView,
  now: number,
  layout: "footer" | "sidebar" | "compact" = "footer",
  date = localDate,
) {
  const snapshot = view.snapshot
  const windows = snapshot?.windows ?? []
  const weekly = windows.find((window) => window.label === "Weekly")
  const preferred = weekly ?? windows[0]
  if (!snapshot || !preferred) {
    return view.state === "waiting" ? "waiting for quota data" : "weekly quota unavailable"
  }
  if (layout === "compact") return percentage(preferred)
  return layout === "sidebar" ? formatWindow(preferred, now, date, "\n") : formatWindow(preferred, now, undefined)
}

export function formatUsage(view: ProviderUsageView, now: number, details = false, date = localDate) {
  if (!view.name) return ""
  const { snapshot } = view
  if (!details || !snapshot?.windows.length) return `${view.name} · ${formatMeter(view, now, "footer", date)}`
  const { windows } = snapshot
  return [
    view.name,
    ...windows.map((window) => formatWindow(window, now, date)),
    ...(!windows.some((w) => w.label === "Weekly") ? ["Weekly quota not reported."] : []),
    `Last reading: ${date(snapshot.updatedAt)}${view.state === "stale" ? " (stale)" : ""}`,
  ].join("\n")
}
