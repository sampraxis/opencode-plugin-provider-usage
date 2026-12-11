import assert from "node:assert/strict"
import { test } from "node:test"
import { createUsageLifecycle } from "../lifecycle.ts"

void test("quota refresh is tied to root session creation and successful task completion, not work steps", async () => {
  const calls: string[] = []
  const handle = createUsageLifecycle({
    supports: (provider) => provider === "openai",
    defaultProvider: async () => "openai",
    isRoot: async (id) => id !== "child",
    refresh: async (provider, reason) => {
      calls.push(`${provider}:${reason}`)
    },
  })
  await handle({ type: "created", sessionID: "child", child: true })
  await handle({ type: "created", sessionID: "other", providerID: "other", child: false })
  assert.deepEqual(calls, [])
  await handle({ type: "created", sessionID: "root", child: false })
  assert.deepEqual(calls, ["openai:session-start"])
  await handle({ type: "step", sessionID: "root", providerID: "openai" })
  await handle({ type: "step", sessionID: "root", providerID: "openai" })
  await handle({ type: "step", sessionID: "child", providerID: "openai" })
  await handle({ type: "succeeded", sessionID: "child" })
  assert.deepEqual(calls, ["openai:session-start"])
  await handle({ type: "succeeded", sessionID: "root" })
  await handle({ type: "succeeded", sessionID: "root" })
  assert.deepEqual(calls, ["openai:session-start", "openai:task-complete"])
})

void test("failed, interrupted, deleted, unsupported, or model-free runs do not refresh later", async () => {
  const calls: string[] = []
  const handle = createUsageLifecycle({
    supports: (provider) => provider === "openai",
    defaultProvider: async () => "openai",
    isRoot: async () => true,
    refresh: async (provider, reason) => {
      calls.push(`${provider}:${reason}`)
    },
  })
  await handle({ type: "step", sessionID: "root", providerID: "openai" })
  await handle({ type: "closed", sessionID: "root" })
  await handle({ type: "step", sessionID: "root", providerID: "other" })
  await handle({ type: "succeeded", sessionID: "root" })
  assert.deepEqual(calls, [])
})
