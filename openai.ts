import type { Plugin } from "@opencode/plugin"
import type { HeaderResult } from "./diagnostics.ts"
import { UsageReadError } from "./usage.ts"
import type { UsageProvider, UsageWindow } from "./usage.ts"

type Integration = Plugin.Context["integration"]

const ID = "openai"
// This is the endpoint used by the Codex client for legacy Codex OAuth, not the public API.
const CODEX_USAGE = "https://chatgpt.com/backend-api/wham/usage"
const CHATGPT_METHODS = new Set(["chatgpt-token-sharing", "chatgpt-browser", "chatgpt-headless"])

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return
  return value as Record<string, unknown>
}

function usageWindow(percent: unknown, minutes: unknown, reset: unknown): UsageWindow | undefined {
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) return
  const resetsAt =
    typeof reset === "number" && Number.isSafeInteger(reset) && reset > 0 && reset < 8.64e12 ? reset * 1000 : null
  const label =
    minutes === 7 * 24 * 60
      ? "Weekly"
      : minutes === 5 * 60
        ? "5-hour"
        : minutes === 24 * 60
          ? "Daily"
          : typeof minutes === "number" && Number.isSafeInteger(minutes) && minutes > 0
            ? `${minutes} min`
            : "Usage"
  return { label, usedPercent: percent, resetsAt }
}

export function parseCodexUsage(payload: unknown): readonly UsageWindow[] {
  const limits = record(payload)?.rate_limit
  if (limits === null) return []
  const meter = record(limits)
  if (!meter) throw new Error("Unrecognized Codex quota response")
  return [meter.primary_window, meter.secondary_window].flatMap((item) => {
    const window = record(item)
    const seconds = window?.limit_window_seconds
    const parsed = usageWindow(
      window?.used_percent,
      typeof seconds === "number" ? seconds / 60 : null,
      window?.reset_at,
    )
    return parsed ? [parsed] : []
  })
}

export function parseCodexHeaders(headers: Headers, observedAt = Date.now()): readonly UsageWindow[] {
  const number = (name: string) => {
    const value = headers.get(name)?.trim()
    return value ? Number(value) : undefined
  }
  return ["x-codex-primary", "x-codex-secondary"].flatMap((prefix) => {
    const parsed = usageWindow(
      number(`${prefix}-used-percent`),
      number(`${prefix}-window-minutes`),
      number(`${prefix}-reset-at`),
    )
    if (parsed && parsed.resetsAt === null) {
      const delay = number(`${prefix}-reset-after-seconds`)
      if (delay !== undefined && Number.isSafeInteger(delay) && delay >= 0) {
        const reset = observedAt + delay * 1000
        if (Number.isSafeInteger(reset) && reset <= 8.64e15) parsed.resetsAt = reset
      }
    }
    return parsed ? [parsed] : []
  })
}

function retryAfter(value: string | null, now: number) {
  if (!value) return now
  if (/^\d+$/.test(value)) {
    const retryAt = now + Number(value) * 1000
    return Number.isSafeInteger(retryAt) ? retryAt : now
  }
  const date = Date.parse(value)
  return Number.isFinite(date) ? date : now
}

export function createOpenAI(
  integration: Pick<Integration, "connection">,
  request = fetch,
  now = Date.now,
): UsageProvider & {
  observe(
    request: Request,
    response: Response,
    report?: (result: HeaderResult) => void,
  ): Promise<{ key: string; windows: readonly UsageWindow[] } | undefined>
} {
  const active = async () => {
    const connection = await integration.connection.active(ID)
    return connection?.type === "credential" && connection.method === "oauth" ? connection : undefined
  }

  async function credential() {
    const connection = await active()
    if (!connection) return
    const value = await integration.connection.resolve(connection)
    if (value?.type !== "oauth" || !CHATGPT_METHODS.has(value.methodID)) return
    return { key: connection.id, value }
  }

  return {
    id: ID,
    name: "OpenAI",
    async activeKey() {
      return (await active())?.id
    },
    async connect() {
      const auth = await credential()
      if (!auth) return
      const { key, value } = auth
      return {
        key,
        async read(signal, reportStatus) {
          const headers = new Headers({ accept: "application/json", authorization: `Bearer ${value.access}` })
          const accountID = value.metadata?.accountID ?? value.metadata?.accountId
          if (typeof accountID === "string" && accountID) headers.set("chatgpt-account-id", accountID)
          const response = await request(CODEX_USAGE, {
            method: "GET",
            headers,
            redirect: "error",
            signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
          })
          reportStatus?.(response.status)
          if (!response.ok) {
            await response.body?.cancel()
            if (response.status === 401 || response.status === 403) throw new UsageReadError(Infinity)
            if (response.status === 429 || response.status === 503) {
              throw new UsageReadError(retryAfter(response.headers.get("retry-after"), now()))
            }
            throw new Error("Codex quota read failed")
          }
          return parseCodexUsage(await response.json())
        },
      }
    },
    async observe(modelRequest, response, report) {
      const url = new URL(modelRequest.url)
      const firstParty =
        (url.origin === "https://api.openai.com" && url.pathname === "/v1/responses") ||
        (url.origin === "https://chatgpt.com" && url.pathname === "/backend-api/codex/responses")
      if (!firstParty || !response.ok) {
        report?.("ignored")
        return
      }
      const windows = parseCodexHeaders(response.headers, now())
      report?.(
        windows.some((w) => w.label === "Weekly")
          ? "weekly"
          : windows.length && windows.every((w) => w.label !== "Usage")
            ? "other-window"
            : Array.from(response.headers.keys()).some((name) => /^x-codex-(primary|secondary)-/.test(name))
              ? "unrecognized"
              : "missing",
      )
      if (!windows.length) return
      const auth = await credential()
      if (!auth || modelRequest.headers.get("authorization") !== `Bearer ${auth.value.access}`) return
      return { key: auth.key, windows }
    },
  }
}
