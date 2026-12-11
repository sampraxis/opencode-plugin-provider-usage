import assert from "node:assert/strict"
import { test } from "node:test"
import { createDiagnostics } from "../diagnostics.ts"

void test("diagnostics distinguish no HTTP transport, a missing reading, and a cached weekly result for this task", () => {
  const traces = createDiagnostics()
  traces.current("a").websocket = true
  assert.match(traces.report("a"), /HTTP response hook: not seen/)
  assert.match(traces.report("a"), /WebSocket handshake: seen/)
  assert.doesNotMatch(traces.report("a"), /not reported by OpenAI/)
  traces.current("a").http = true
  traces.current("a").headers = "missing"
  assert.match(traces.report("a"), /not reported by OpenAI/)
  const trace = traces.current("a")
  trace.headers = "weekly"
  trace.finished = true
  assert.match(traces.report("a"), /shared cache: no/)
  trace.cached = true
  assert.match(traces.report("a"), /shared cache: yes/)
  assert.match(traces.report("b"), /No task observed/)
  traces.start("a")
  assert.doesNotMatch(traces.report("a"), /weekly quota headers: recognized|shared cache: yes/i)
  traces.remove("a")
  assert.match(traces.report("a"), /No task observed/)
})
