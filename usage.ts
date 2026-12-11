export interface UsageWindow {
  label: string
  usedPercent: number
  resetsAt: number | null
  retained?: boolean
}

export interface UsageSnapshot {
  updatedAt: number
  windows: readonly UsageWindow[]
}

export interface UsageObservation extends UsageSnapshot {
  key: string
}

export interface UsageView {
  state: "waiting" | "unavailable" | "ready" | "stale"
  snapshot: UsageSnapshot | null
}

export interface UsageAccount {
  key: string
  read?: (signal: AbortSignal, reportStatus?: (status: number) => void) => Promise<readonly UsageWindow[]>
}

export interface UsageProvider {
  id: string
  name: string
  activeKey(): Promise<string | undefined>
  connect(): Promise<UsageAccount | undefined>
}

export class UsageReadError extends Error {
  readonly retryAt: number

  constructor(retryAt: number) {
    super("Quota read throttled")
    this.retryAt = retryAt
  }
}

type RefreshReason = "first-read" | "session-start" | "task-complete" | "active-task"

interface Entry {
  httpStatus?: number
  snapshot?: UsageSnapshot
  unavailable?: boolean
  retryAt: number
  attemptedAt: number
  pending?: Promise<void>
}

const START_MAX_AGE = 5 * 60_000
const MIN_READ_INTERVAL = 30_000
const ACTIVE_INTERVAL = 2 * 60_000
const FAILURE_BACKOFF = 2 * 60_000

function retainWeekly(previous: UsageSnapshot | undefined, windows: readonly UsageWindow[]) {
  const weekly = previous?.windows.find((w) => w.label === "Weekly")
  return weekly && !windows.some((w) => w.label === "Weekly") ? [...windows, { ...weekly, retained: true }] : windows
}

export function createUsageCache(now = Date.now) {
  const entries = new Map<string, Entry>()
  const listeners = new Set<(providerID: string) => void>()
  const active = new Map<UsageProvider, Set<AbortSignal>>()
  let timer: ReturnType<typeof setInterval> | undefined

  function getEntry(providerID: string, key: string) {
    const id = JSON.stringify([providerID, key])
    let entry = entries.get(id)
    if (!entry) {
      entry = { retryAt: -Infinity, attemptedAt: -Infinity }
      entries.set(id, entry)
    }
    return entry
  }

  function publish(providerID: string) {
    for (const listener of listeners) listener(providerID)
  }

  function expired(snapshot: UsageSnapshot, at: number) {
    return snapshot.windows.some((window) => window.resetsAt !== null && window.resetsAt <= at)
  }

  const cache = {
    watch(provider: UsageProvider, signal: AbortSignal) {
      if (signal.aborted) return
      const tasks = active.get(provider) ?? new Set<AbortSignal>()
      tasks.add(signal)
      active.set(provider, tasks)
      timer ??= setInterval(() => {
        for (const [source, running] of active) {
          const task = running.values().next().value
          if (task)
            void cache.refresh(source, "active-task", task).catch(() => {
              console.warn("[provider-usage] Could not check active account quota.")
            })
        }
      }, ACTIVE_INTERVAL)
      signal.addEventListener(
        "abort",
        () => {
          tasks.delete(signal)
          if (!tasks.size) active.delete(provider)
          if (!active.size) {
            clearInterval(timer)
            timer = undefined
          }
        },
        { once: true },
      )
    },
    async lastStatus(provider: UsageProvider) {
      const key = await provider.activeKey()
      return key ? getEntry(provider.id, key).httpStatus : undefined
    },
    subscribe(listener: (providerID: string) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async view(provider: UsageProvider, initialize?: AbortSignal): Promise<UsageView> {
      const key = await provider.activeKey()
      if (!key) return { state: "unavailable", snapshot: null }
      const entry = getEntry(provider.id, key)
      if (initialize && !entry.snapshot) {
        await cache.refresh(provider, "first-read", initialize)
        // The user may have switched accounts while the shared request was running.
        return cache.view(provider)
      }
      const snapshot = entry.snapshot ?? null
      if (!snapshot) return { state: entry.unavailable ? "unavailable" : "waiting", snapshot }
      return {
        state: entry.unavailable || expired(snapshot, now()) ? "stale" : "ready",
        snapshot,
      }
    },
    observe(providerID: string, reading: UsageObservation) {
      if (!reading.windows.length) return false
      const entry = getEntry(providerID, reading.key)
      if (entry.snapshot && entry.snapshot.updatedAt > reading.updatedAt) return false
      const previous = entry.snapshot?.windows
      const windows = retainWeekly(entry.snapshot, reading.windows)
      const changed =
        entry.unavailable ||
        previous?.length !== windows.length ||
        windows.some((w, index) => {
          const old = previous?.[index]
          return (
            old?.label !== w.label ||
            old.usedPercent !== w.usedPercent ||
            old.resetsAt !== w.resetsAt ||
            old.retained !== w.retained
          )
        })
      entry.snapshot = { updatedAt: reading.updatedAt, windows }
      entry.unavailable = false
      if (changed) publish(providerID)
      return true
    },
    async refresh(provider: UsageProvider, reason: RefreshReason, signal: AbortSignal) {
      if (signal.aborted) return
      const key = await provider.activeKey()
      if (!key || signal.aborted) return
      const entry = getEntry(provider.id, key)
      if (entry.pending) return entry.pending
      if (reason === "first-read" && (entry.snapshot || entry.unavailable)) return

      const at = now()
      if (
        reason === "active-task" &&
        at - Math.max(entry.snapshot?.updatedAt ?? -Infinity, entry.attemptedAt) < ACTIVE_INTERVAL
      )
        return
      if (at < entry.retryAt || at - entry.attemptedAt < MIN_READ_INTERVAL) return
      const maxAge = reason === "session-start" ? START_MAX_AGE : MIN_READ_INTERVAL
      const previous = entry.snapshot
      if (previous && !expired(previous, at) && at - previous.updatedAt < maxAge) return

      entry.pending = Promise.resolve().then(async () => {
        let update = false
        try {
          const account = await provider.connect()
          if (
            !account ||
            account.key !== key ||
            entry.snapshot !== previous ||
            (reason === "active-task" && signal.aborted)
          )
            return
          if (!account.read) {
            if (!entry.snapshot && !entry.unavailable) {
              entry.unavailable = true
              update = true
            }
            return
          }
          entry.attemptedAt = now()
          // The read belongs to the account, not to the location that started it.
          entry.httpStatus = undefined
          const windows = await account.read(AbortSignal.timeout(10_000), (status) => {
            entry.httpStatus = status
          })
          // A newer reading from a normal model response wins over an in-flight read.
          if (entry.snapshot !== previous) return
          if (windows.length) entry.snapshot = { updatedAt: now(), windows: retainWeekly(previous, windows) }
          entry.unavailable = windows.length === 0
          update = true
        } catch (error) {
          entry.retryAt = Math.max(now() + FAILURE_BACKOFF, error instanceof UsageReadError ? error.retryAt : 0)
          if (entry.snapshot === previous) {
            entry.unavailable = true
            update = true
          }
        } finally {
          entry.pending = undefined
          if (update) publish(provider.id)
        }
      })
      return entry.pending
    },
  }
  return cache
}

// Location-specific plugin modules may be evaluated independently by the host.
const serviceKey = Symbol.for("opencode-provider-usage.account-cache.v6")
export function serverUsageCache() {
  const server = globalThis as typeof globalThis & { [serviceKey]?: ReturnType<typeof createUsageCache> }
  return (server[serviceKey] ??= createUsageCache())
}
