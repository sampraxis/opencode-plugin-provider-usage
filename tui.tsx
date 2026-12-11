import { Plugin } from "@opencode/plugin/tui"
import type { BoxRenderable } from "@opentui/core"
import { createEffect, createRoot, createSignal, onCleanup, onMount, Show } from "solid-js"
import { formatMeter, formatUsage } from "./format.ts"
import type { ProviderUsageView } from "./format.ts"
import { ProviderUsage } from "./rpc.ts"

function ResponsiveMeter(props: { view: ProviderUsageView; now: number; context: Plugin.Context }) {
  let box: BoxRenderable | undefined
  const [columns, setColumns] = createSignal(Infinity)
  onMount(() => {
    if (box) setColumns(box.width)
  })
  const full = () => formatMeter(props.view, props.now)
  const compact = () => formatMeter(props.view, props.now, "compact")
  // Keep the preferred width independent of the displayed text so expanding can restore the full line.
  return (
    <box
      ref={(node: BoxRenderable) => {
        box = node
      }}
      flexGrow={1}
      maxWidth={full().length}
      minWidth={0}
      flexShrink={1}
      height={1}
      onSizeChange={function (this: BoxRenderable) {
        setColumns(this.width)
      }}
    >
      <text fg={props.context.theme.text.muted} wrapMode="none" truncate>
        {columns() >= full().length ? full() : compact()}
      </text>
    </box>
  )
}

async function readUsage(context: Plugin.Context, providerID: string, signal?: AbortSignal) {
  const location = context.location ?? context.data.location.default()
  const rpc = context.client.rpc(ProviderUsage)
  return (await rpc.status({ providerID }, { location, signal })) as ProviderUsageView
}

function createUsageDisplay(context: Plugin.Context) {
  const [view, setView] = createSignal<ProviderUsageView>()
  const [now, setNow] = createSignal(Date.now())
  const selectedProvider = () => context.ui.model.current()?.providerID

  createEffect(() => {
    const providerID = context.ui.router.current().type === "session" ? selectedProvider() : undefined
    const location = context.location ?? context.data.location.default()
    const client = context.client
    setView(undefined)
    if (!providerID) return

    let activeRead: AbortController | undefined
    const sync = () => {
      activeRead?.abort()
      const read = new AbortController()
      activeRead = read
      void readUsage(context, providerID, read.signal)
        .then((status) => {
          if (!read.signal.aborted) setView(status)
        })
        .catch(() => {
          if (!read.signal.aborted) setView(undefined)
        })
    }
    const rpc = client.rpc(ProviderUsage)
    const stop = rpc.events.on("changed", (event) => {
      const data = event.data as { providerID: string }
      if (data.providerID === providerID && event.location.directory === location?.directory) sync()
    })
    const switched = context.data.on("credential.switched", (event) => {
      if (event.data.integrationID === providerID) {
        setView(undefined)
        sync()
      }
    })
    sync()
    onCleanup(() => {
      activeRead?.abort()
      stop()
      switched()
    })
  })

  // Only the displayed countdown changes on a timer; it never reads the server.
  const clock = setInterval(() => setNow(Date.now()), 15_000)
  onCleanup(() => clearInterval(clock))

  return { view: () => (view()?.name ? view() : undefined), now }
}

export default Plugin.define({
  id: "opencode-provider-usage.tui",
  setup(context) {
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "provider-usage.status",
          title: "Show provider usage",
          palette: true,
          slash: { name: "provider-usage" },
          async run() {
            const providerID = context.ui.model.current()?.providerID
            let message = "No quota data for the selected provider."
            if (providerID) {
              try {
                const status = await readUsage(context, providerID)
                message = formatUsage(status, Date.now(), true) || message
                if (providerID === "openai") {
                  const route = context.ui.router.current()
                  if (route.type === "session") {
                    const location = context.location ?? context.data.location.default()
                    const trace = (await context.client
                      .rpc(ProviderUsage)
                      .diagnostic({ sessionID: route.sessionID }, { location })) as { message: string }
                    message += `\n\nSession diagnostic\n${trace.message}`
                  }
                  message += "\n\nManage ChatGPT usage: https://chatgpt.com/settings/usage"
                }
              } catch {
                message = "Could not read quota status from OpenCode."
              }
            }
            await context.ui.dialog.alert({ title: "Provider usage", message })
          },
        },
      ],
    }))
    const display = createRoot((dispose) => ({ ...createUsageDisplay(context), dispose }))
    const removeSidebar = context.ui.slot({
      prepend: "sidebar.content",
      render: () => (
        <Show when={display.view()}>
          {(status) => (
            <box flexShrink={0}>
              <text fg={context.theme.text.base}>
                <b>{status().name} subscription</b>
              </text>
              <text fg={context.theme.text.muted} wrapMode="word">
                {formatMeter(status(), display.now(), "sidebar")}
              </text>
            </box>
          )}
        </Show>
      ),
    })
    const removeFooter = context.ui.slot({
      after: "prompt.footer",
      render: (props) => (
        <Show when={props.sessionID && props.mode === "normal" ? display.view() : undefined}>
          {(status) => <ResponsiveMeter context={context} view={status()} now={display.now()} />}
        </Show>
      ),
    })
    return () => {
      removeSidebar()
      removeFooter()
      display.dispose()
    }
  },
})
