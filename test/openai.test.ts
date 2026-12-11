import assert from "node:assert/strict"
import { test } from "node:test"
import { Integration } from "@opencode/plugin"
import { createOpenAI, parseCodexHeaders, parseCodexUsage } from "../openai.ts"
import { createUsageCache, UsageReadError } from "../usage.ts"

const reset = 1_800_000_000
const payload = {
  rate_limit: {
    primary_window: { used_percent: 3, limit_window_seconds: 18_000, reset_at: reset },
    secondary_window: { used_percent: 68, limit_window_seconds: 604_800, reset_at: reset },
  },
}
const headerData = {
  "x-codex-secondary-used-percent": "68",
  "x-codex-secondary-window-minutes": "10080",
  "x-codex-secondary-reset-at": String(reset),
}

function integration(methodID: string, method: "key" | "oauth" = "oauth") {
  return {
    connection: {
      active: async () => ({ type: "credential" as const, id: "account", label: "Test account", method }),
      resolve: async () => ({
        type: "oauth" as const,
        methodID: Integration.MethodID.make(methodID),
        access: "test-access",
        refresh: "test-refresh",
        expires: (reset + 60) * 1000,
        metadata: { accountID: "test-workspace" },
      }),
      status: async () => {},
    },
  }
}

void test("parses both reported Codex windows without guessing which is weekly", () => {
  assert.deepEqual(parseCodexUsage(payload), [
    { label: "5-hour", usedPercent: 3, resetsAt: reset * 1000 },
    { label: "Weekly", usedPercent: 68, resetsAt: reset * 1000 },
  ])
  assert.deepEqual(parseCodexUsage({ rate_limit: null }), [])
  assert.throws(() => parseCodexUsage({}), /Unrecognized/)
  assert.deepEqual(parseCodexHeaders(new Headers(headerData)), [
    { label: "Weekly", usedPercent: 68, resetsAt: reset * 1000 },
  ])
  assert.deepEqual(parseCodexHeaders(new Headers({ "x-codex-secondary-used-percent": " " })), [])
  assert.deepEqual(parseCodexHeaders(new Headers({ "x-codex-primary-used-percent": "0" })), [
    { label: "Usage", usedPercent: 0, resetsAt: null },
  ])
})

void test("ChatGPT and legacy Codex OAuth use the fixed quota endpoint; keys and unrelated credentials are excluded", async () => {
  const initiations: (RequestInit | undefined)[] = []
  const fetcher: typeof fetch = async (input, init) => {
    assert.equal(input, "https://chatgpt.com/backend-api/wham/usage")
    initiations.push(init)
    return Response.json(payload)
  }
  const modern = createOpenAI(integration("chatgpt-token-sharing"), fetcher)
  const key = createOpenAI(integration("api-key", "key"), fetcher)
  const other = createOpenAI(integration("some-oauth"), fetcher)
  assert.equal(await key.connect(), undefined)
  assert.equal(await other.connect(), undefined)
  assert.equal(initiations.length, 0)

  const codex = createOpenAI(integration("chatgpt-browser"), fetcher)
  for (const provider of [codex, modern]) {
    const account = await provider.connect()
    assert.ok(account?.read)
    assert.deepEqual(await account.read(new AbortController().signal), parseCodexUsage(payload))
  }
  assert.equal(initiations.length, 2)
  const init = initiations[0]
  assert.equal(init?.redirect, "error")
  assert.equal(init?.method, "GET")
  assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-access")
  assert.equal(new Headers(init?.headers).get("chatgpt-account-id"), "test-workspace")
})

void test("matches passive headers only on the active OAuth account and recognized first-party route", async () => {
  const fetcher: typeof fetch = async () => assert.fail("A passive observation must not fetch")
  const modern = createOpenAI(integration("chatgpt-token-sharing"), fetcher)
  const reply = new Response(null, { headers: headerData })
  const authorized = { headers: { authorization: "Bearer test-access" } }
  const url = "https://api.openai.com/v1/responses"
  assert.deepEqual(await modern.observe(new Request(url, authorized), reply), {
    key: "account",
    windows: parseCodexHeaders(reply.headers),
  })
  assert.equal(await modern.observe(new Request(url), reply), undefined)
  assert.equal(await modern.observe(new Request("https://proxy.test/v1/responses", authorized), reply), undefined)
  assert.equal(await modern.observe(new Request(url, authorized), new Response()), undefined)
})

void test("a rejected configured connection reports the status and never retries on later tasks", async () => {
  for (const status of [401, 403]) {
    let time = reset * 1000
    let calls = 0
    const config = integration("chatgpt-token-sharing")
    const provider = createOpenAI(
      {
        connection: {
          ...config.connection,
          resolve: async () => ({ ...(await config.connection.resolve()), metadata: {} }),
        },
      },
      async (_url, init) => {
        calls++
        assert.equal(new Headers(init?.headers).has("chatgpt-account-id"), false)
        return new Response(null, { status })
      },
    )
    const cache = createUsageCache(() => time)
    const signal = new AbortController().signal
    assert.equal((await cache.view(provider, signal)).state, "unavailable")
    time += 7 * 24 * 60 * 60_000
    await cache.refresh(provider, "task-complete", signal)
    assert.equal(await cache.lastStatus(provider), status)
    assert.equal(calls, 1)
  }
})

void test("diagnostic distinguishes absent headers, malformed windows, and recognized weekly data without reading the body", async () => {
  const provider = createOpenAI(integration("chatgpt-token-sharing"), async () => assert.fail("unexpected fetch"))
  const request = new Request("https://api.openai.com/v1/responses", {
    headers: { authorization: "Bearer test-access" },
  })
  for (const [headers, expected] of [
    [{}, "missing"],
    [{ "x-codex-primary-used-percent": "invalid" }, "unrecognized"],
    [{ "x-codex-primary-used-percent": "2", "x-codex-primary-window-minutes": "300" }, "other-window"],
    [headerData, "weekly"],
  ] as const) {
    const response = new Response("private response", { headers: new Headers(Object.entries(headers)) })
    const results: string[] = []
    await provider.observe(request, response, (result) => results.push(result))
    assert.deepEqual(results, [expected])
    assert.equal(response.bodyUsed, false)
  }
})

void test("relative reset headers use the observation time and valid absolute resets take precedence", () => {
  const headers = new Headers({ "x-codex-primary-used-percent": "32", "x-codex-primary-reset-after-seconds": "120" })
  const observed = 1_800_000_000_123
  const reset = () => parseCodexHeaders(headers, observed)[0]?.resetsAt
  assert.equal(reset(), observed + 120_000)
  headers.set("x-codex-primary-reset-at", "1800000060")
  assert.equal(reset(), 1_800_000_060_000)
  headers.delete("x-codex-primary-reset-at")
  for (const invalid of ["-1", "broken", "1e90"]) {
    headers.set("x-codex-primary-reset-after-seconds", invalid)
    assert.equal(reset(), null)
  }
  headers.set("x-codex-primary-reset-after-seconds", "0")
  assert.equal(reset(), observed)
})

void test("both numeric and date-form Retry-After are propagated", async () => {
  const now = reset * 1000
  for (const [retryAfter, retryAt] of [
    ["300", now + 300_000],
    [new Date(now + 600_000).toUTCString(), now + 600_000],
  ] as const) {
    const fetcher: typeof fetch = async () =>
      new Response(null, { status: 429, headers: { "retry-after": retryAfter } })
    const provider = createOpenAI(integration("chatgpt-headless"), fetcher, () => now)
    const account = await provider.connect()
    assert.ok(account?.read)
    await assert.rejects(
      account.read(new AbortController().signal),
      (error) => error instanceof UsageReadError && error.retryAt === retryAt,
    )
  }
})
