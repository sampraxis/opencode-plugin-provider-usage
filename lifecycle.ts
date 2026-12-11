export type UsageSessionEvent =
  | { type: "created"; sessionID: string; providerID?: string; child: boolean }
  | { type: "step"; sessionID: string; providerID: string }
  | { type: "succeeded"; sessionID: string }
  | { type: "closed"; sessionID: string }

export function createUsageLifecycle(options: {
  supports(providerID: string): boolean
  defaultProvider(): Promise<string | undefined>
  isRoot(sessionID: string): Promise<boolean>
  watch?(providerID: string, signal: AbortSignal): void
  refresh(providerID: string, reason: "session-start" | "task-complete"): Promise<void>
}) {
  const inFlight = new Map<string, { providers: Set<string>; root: Promise<boolean>; stop: AbortController }>()
  return async (event: UsageSessionEvent) => {
    switch (event.type) {
      case "created": {
        if (event.child) return
        const provider = event.providerID ?? (await options.defaultProvider())
        if (provider && options.supports(provider)) await options.refresh(provider, "session-start")
        return
      }
      case "step": {
        if (!options.supports(event.providerID)) return
        let task = inFlight.get(event.sessionID)
        if (!task) {
          task = { providers: new Set(), root: options.isRoot(event.sessionID), stop: new AbortController() }
          inFlight.set(event.sessionID, task)
        }
        if (task.providers.has(event.providerID)) return
        task.providers.add(event.providerID)
        if ((await task.root) && !task.stop.signal.aborted) options.watch?.(event.providerID, task.stop.signal)
        return
      }
      case "succeeded": {
        const task = inFlight.get(event.sessionID)
        task?.stop.abort()
        inFlight.delete(event.sessionID)
        if (!task || !(await task.root)) return
        await Promise.all([...task.providers].map((provider) => options.refresh(provider, "task-complete")))
        return
      }
      case "closed":
        inFlight.get(event.sessionID)?.stop.abort()
        inFlight.delete(event.sessionID)
    }
  }
}
