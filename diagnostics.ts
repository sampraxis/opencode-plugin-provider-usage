export type HeaderResult = "missing" | "other-window" | "unrecognized" | "weekly" | "ignored" | "failed"

interface Trace {
  websocket: boolean
  http: boolean
  headers: HeaderResult | null
  cached: boolean
  finished: boolean
}

// Task-scoped flags only. Never retain header values, bodies, tokens or URLs.
export function createDiagnostics() {
  const traces = new Map<string, Trace>()
  function start(id: string) {
    traces.delete(id)
    if (traces.size >= 256) traces.delete(traces.keys().next().value!)
    const trace = { websocket: false, http: false, headers: null, cached: false, finished: false }
    traces.set(id, trace)
    return trace
  }
  const current = (id: string) => traces.get(id) ?? start(id)
  return {
    start,
    current,
    remove: (id: string) => traces.delete(id),
    report(id: string) {
      const t = traces.get(id)
      if (!t) return "No task observed in this session since the plugin loaded."
      const lines = [
        `Task: ${t.finished ? "finished" : "in progress"}`,
        `HTTP response hook: ${t.http ? "seen" : "not seen"}`,
      ]
      if (t.websocket) lines.push("WebSocket handshake: seen (HTTP response headers may not be available).")
      const descriptions = {
        weekly: "Weekly quota headers: recognized.",
        missing: "Weekly usage not reported by OpenAI (no Codex quota headers).",
        "other-window": "Weekly usage not reported by OpenAI (only other windows were reported).",
        unrecognized: "Quota headers present, but no valid weekly window could be identified.",
        ignored: "Response not eligible for quota observation (route or HTTP status).",
        failed: "Quota observation failed.",
      }
      if (t.headers) lines.push(descriptions[t.headers])
      lines.push(`Weekly reading from this task reached the shared cache: ${t.cached ? "yes" : "no"}.`)
      return lines.join("\n")
    },
  }
}
