import assert from "node:assert/strict"
import { test } from "node:test"
import { createUsageCache, serverUsageCache, UsageReadError } from "../usage.ts"
import type { UsageProvider, UsageWindow } from "../usage.ts"

const start = 1_800_000_000_000
const weekly = { label: "Weekly", usedPercent: 68, resetsAt: start + 7 * 24 * 60 * 60_000 }

function fixture(read?: () => Promise<readonly UsageWindow[]>) {
  let time = start
  let requests = 0
  let key = "a"
  const cache = createUsageCache(() => time)
  const signal = new AbortController().signal
  const provider: UsageProvider = {
    id: "fake",
    name: "Fake Cloud",
    activeKey: async () => key,
    connect: async () => ({
      key,
      read: async () => {
        requests++
        return read ? read() : [weekly]
      },
    }),
  }
  return {
    cache,
    provider,
    advance: (ms: number) => {
      time += ms
    },
    switchAccount: (id: string) => {
      key = id
    },
    requests: () => requests,
    begin: () => cache.refresh(provider, "session-start", signal),
    finish: () => cache.refresh(provider, "task-complete", signal),
    view: () => cache.view(provider),
  }
}

void test("active tasks share periodic reads, skip fresh observations, and stop checking when idle", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const f = fixture()
  const first = new AbortController()
  const second = new AbortController()
  const tick = async (ms: number) => {
    f.advance(ms)
    t.mock.timers.tick(ms)
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  f.cache.watch(f.provider, first.signal)
  f.cache.watch({ ...f.provider }, second.signal)
  await tick(119_999)
  assert.equal(f.requests(), 0)
  await tick(1)
  assert.equal(f.requests(), 1)
  first.abort()
  await tick(90_000)
  f.cache.observe("fake", { key: "a", updatedAt: start + 210_000, windows: [weekly] })
  await tick(30_000)
  assert.equal(f.requests(), 1)
  await tick(120_000)
  assert.equal(f.requests(), 2)
  second.abort()
  await tick(600_000)
  assert.equal(f.requests(), 2)
})

void test("session starts share a recent reading; task completion observes the shorter cooldown", async () => {
  const f = fixture()
  await Promise.all([f.begin(), f.begin(), f.begin()])
  assert.equal(f.requests(), 1)
  f.advance(29_999)
  await f.finish()
  assert.equal(f.requests(), 1)
  f.advance(1)
  await f.begin()
  assert.equal(f.requests(), 1)
  await Promise.all([f.finish(), f.finish()])
  assert.equal(f.requests(), 2)
  f.advance(5 * 60_000)
  await f.begin()
  assert.equal(f.requests(), 3)
})

void test("two independently loaded locations share a cold read even if the initiating location closes", async () => {
  const secondModule = (await import(
    new URL("../usage.ts?location=second", import.meta.url).href
  )) as typeof import("../usage.ts")
  const first = serverUsageCache()
  const second = secondModule.serverUsageCache()
  const started = Promise.withResolvers<void>()
  const result = Promise.withResolvers<readonly UsageWindow[]>()
  const closed = new AbortController()
  const open = new AbortController()
  let requests = 0
  const provider: UsageProvider = {
    id: "fake",
    name: "Fake Cloud",
    activeKey: async () => "shared-account",
    connect: async () => ({
      key: "shared-account",
      async read(signal) {
        requests++
        started.resolve()
        const windows = await result.promise
        signal.throwIfAborted()
        return windows
      },
    }),
  }
  const viewA = first.view(provider, closed.signal)
  await started.promise
  const projectB = { ...provider }
  const viewB = second.view(projectB, open.signal)
  const completion = second.refresh(projectB, "task-complete", open.signal)
  closed.abort()
  result.resolve([weekly])
  await completion
  const reading = await viewA
  assert.deepEqual(reading.snapshot?.windows, [weekly])
  assert.deepEqual(await viewB, reading)
  assert.deepEqual(await second.view(projectB, open.signal), reading)
  assert.equal(requests, 1)
})

void test("a failed cold read cannot trigger a retry loop through status notifications", async () => {
  const f = fixture(async () => {
    throw new UsageReadError(start + 300_000)
  })
  const signal = new AbortController().signal
  const status = () => f.cache.view(f.provider, signal)
  assert.deepEqual(await status(), { state: "unavailable", snapshot: null })
  await Promise.all([status(), f.begin(), f.finish()])
  assert.equal(f.requests(), 1)
  f.advance(300_000)
  await f.begin()
  assert.equal(f.requests(), 2)
})

void test("reading status and crossing a reset do not fetch or assume zero usage", async () => {
  const f = fixture()
  assert.deepEqual(await f.view(), { state: "waiting", snapshot: null })
  await f.begin()
  f.advance(weekly.resetsAt - start)
  const view = await f.view()
  assert.equal(view.state, "stale")
  assert.equal(view.snapshot?.windows[0]?.usedPercent, 68)
  assert.equal(f.requests(), 1)
  await f.begin()
  assert.equal(f.requests(), 2)
})

void test("a recent passive reading suppresses a separate quota read at completion", async () => {
  const f = fixture()
  await f.begin()
  f.advance(60_000)
  f.cache.observe("fake", { key: "a", updatedAt: start + 60_000, windows: [{ ...weekly, usedPercent: 73 }] })
  await f.finish()
  assert.equal(f.requests(), 1)
  assert.equal((await f.view()).snapshot?.windows[0]?.usedPercent, 73)
})

void test("an in-flight read cannot replace a newer passive reading", async () => {
  const result = Promise.withResolvers<readonly UsageWindow[]>()
  const reading = Promise.withResolvers<void>()
  const f = fixture(() => {
    reading.resolve()
    return result.promise
  })
  const request = f.begin()
  await reading.promise
  f.cache.observe("fake", { key: "a", updatedAt: start, windows: [{ ...weekly, usedPercent: 79 }] })
  result.resolve([weekly])
  await request
  assert.equal((await f.view()).snapshot?.windows[0]?.usedPercent, 79)
})

void test("passive observations publish changes before completion and preserve a missing weekly window", async () => {
  const f = fixture()
  const notifications: string[] = []
  f.cache.subscribe((id) => notifications.push(id))
  let updatedAt = start
  const observe = (windows: readonly UsageWindow[]) =>
    f.cache.observe("fake", { key: "a", updatedAt: ++updatedAt, windows })
  observe([weekly])
  observe([{ ...weekly }])
  observe([])
  assert.deepEqual(notifications, ["fake"])
  const revised = { ...weekly, resetsAt: weekly.resetsAt + 60_000 }
  observe([revised])
  assert.deepEqual((await f.view()).snapshot?.windows, [revised])
  const rolling = { label: "5-hour", usedPercent: 12, resetsAt: null }
  observe([rolling])
  observe([rolling])
  assert.deepEqual((await f.view()).snapshot?.windows, [rolling, { ...revised, retained: true }])
  observe([{ ...revised, usedPercent: 70 }])
  assert.equal(notifications.length, 4)
  assert.equal(f.requests(), 0)
})

void test("throttling preserves the last reading and honors Retry-After without background retries", async () => {
  let throttled = false
  const f = fixture(async () => {
    if (throttled) throw new UsageReadError(start + 10 * 60_000)
    return [weekly]
  })
  await f.begin()
  f.advance(30_000)
  throttled = true
  await f.finish()
  assert.deepEqual(await f.view(), { state: "stale", snapshot: { updatedAt: start, windows: [weekly] } })
  f.advance(8 * 60_000)
  await f.finish()
  assert.equal(f.requests(), 2)
  f.advance(2 * 60_000)
  assert.equal(f.requests(), 2)
  throttled = false
  await f.finish()
  assert.equal(f.requests(), 3)
})

void test("a different account cannot see the previous account's reading", async () => {
  const f = fixture()
  await f.begin()
  f.switchAccount("b")
  assert.deepEqual(await f.view(), { state: "waiting", snapshot: null })
  await f.begin()
  assert.equal(f.requests(), 2)
})

void test("a passive-only provider can recover from unavailable without quota reads", async () => {
  const f = fixture()
  const provider = { ...f.provider, connect: async () => ({ key: "a" }) }
  await f.cache.refresh(provider, "session-start", new AbortController().signal)
  assert.deepEqual(await f.view(), { state: "unavailable", snapshot: null })
  f.cache.observe(provider.id, { key: "a", updatedAt: start, windows: [weekly] })
  assert.equal((await f.view()).state, "ready")
  assert.equal(f.requests(), 0)
})
