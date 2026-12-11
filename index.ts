import { Plugin } from "@opencode/plugin"
import { createDiagnostics } from "./diagnostics.ts"
import { createUsageLifecycle } from "./lifecycle.ts"
import { createOpenAI } from "./openai.ts"
import { ProviderUsage } from "./rpc.ts"
import { serverUsageCache } from "./usage.ts"
import type { UsageProvider } from "./usage.ts"

// All locations in this server share readings and rate-limit backoff for the same account.
const cache = serverUsageCache()
const events = [
  "session.created",
  "session.execution.started",
  "session.step.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.deleted",
] as const

export default Plugin.define({
  id: "opencode-provider-usage",
  async setup(ctx) {
    const openai = createOpenAI(ctx.integration)
    const diagnostics = createDiagnostics()
    const providers = new Map<string, UsageProvider>([[openai.id, openai]])
    const controller = new AbortController()
    const { signal } = controller
    const warn = () => {
      if (!signal.aborted) console.warn("[provider-usage] Could not update quota status.")
    }

    const rpc = await ctx.rpc.register(ProviderUsage, {
      async diagnostic(input) {
        const { sessionID } = input as { sessionID: string }
        const status = await cache.lastStatus(openai)
        const direct = status
          ? `Direct quota lookup: HTTP ${status}.`
          : "Direct quota lookup: no HTTP status available."
        return { message: `${direct}\n${diagnostics.report(sessionID)}` }
      },
      async status(input) {
        const { providerID } = input as { providerID: string }
        const provider = providers.get(providerID)
        if (!provider) return { name: null, state: "unavailable", snapshot: null }
        return { name: provider.name, ...(await cache.view(provider, signal)) }
      },
    })
    const unsubscribe = cache.subscribe((providerID) => {
      void rpc.events.emit("changed", { providerID }).catch(warn)
    })

    const handle = createUsageLifecycle({
      supports: (providerID) => providers.has(providerID),
      defaultProvider: async () => (await ctx.model.default()).data?.providerID,
      isRoot: async (sessionID) => !(await ctx.session.get({ sessionID })).parentID,
      watch(providerID, task) {
        const provider = providers.get(providerID)
        if (provider) cache.watch(provider, AbortSignal.any([signal, task]))
      },
      async refresh(providerID, reason) {
        if (signal.aborted) return
        const provider = providers.get(providerID)
        if (!provider) return
        await cache.refresh(provider, reason, signal)
      },
    })

    await ctx.session.hook(
      "experimental.ws.handshake",
      (event) => {
        if (event.kind === "primary") diagnostics.current(event.sessionID).websocket = true
      },
      { providerID: openai.id },
    )
    await ctx.session.hook(
      "http.response",
      async (event) => {
        if (event.kind !== "primary") return
        const trace = diagnostics.current(event.sessionID)
        trace.http = true
        try {
          const updatedAt = Date.now()
          const reading = await openai.observe(event.request, event.response, (result) => {
            if (trace.headers !== "weekly") trace.headers = result
          })
          if (!reading || signal.aborted) return
          const stored = cache.observe(openai.id, { ...reading, updatedAt })
          if (stored && reading.windows.some((window) => window.label === "Weekly")) trace.cached = true
        } catch {
          if (trace.headers !== "weekly") trace.headers = "failed"
          // A usage observation must never interfere with a model response.
          warn()
        }
      },
      { providerID: openai.id },
    )

    void (async () => {
      for await (const event of ctx.event.subscribe({ types: [...events], signal })) {
        const location = event.location ?? (event.type === "session.created" ? event.data.location : undefined)
        if (location?.directory !== ctx.location.directory || location.workspaceID !== ctx.location.workspaceID)
          continue
        const { sessionID } = event.data
        switch (event.type) {
          case "session.execution.started":
            diagnostics.start(sessionID)
            break
          case "session.created":
            void handle({
              type: "created",
              sessionID,
              providerID: event.data.model?.providerID,
              child: Boolean(event.data.parentID),
            }).catch(warn)
            break
          case "session.step.started":
            void handle({ type: "step", sessionID, providerID: event.data.model.providerID }).catch(warn)
            break
          case "session.execution.succeeded":
            diagnostics.current(sessionID).finished = true
            void handle({ type: "succeeded", sessionID }).catch(warn)
            break
          default:
            if (event.type === "session.deleted") diagnostics.remove(sessionID)
            else diagnostics.current(sessionID).finished = true
            void handle({ type: "closed", sessionID }).catch(warn)
        }
      }
    })()
      .catch(warn)
      .finally(() => controller.abort())

    return () => {
      controller.abort()
      unsubscribe()
    }
  },
})
