# Provider Usage for OpenCode V2

Shows the selected provider's usage beneath the session prompt and directly below the session title in the sidebar.
Both displays share one reading, subscription, and local countdown; opening the sidebar makes no quota request.
The footer and sidebar prefer the weekly window, when one is
reported, and shows its percentage used and local reset time. Run `/provider-usage` for all available windows and
the last reading. If there is no reading yet, the first footer or command that needs one starts a single quota read
when the sign-in supports it. Otherwise the command uses the cached result.

After an ordinary OpenAI task finishes, run `/provider-usage` in that session. **Session diagnostic** reports whether
the HTTP response hook ran, whether weekly headers were recognized, and whether that task's weekly reading reached
the shared cache. It also notes observed WebSocket handshakes. No HTTP hook means the plugin did not see response
headers; it does not mean OpenAI omitted them. Diagnostics keep only in-memory flags for recent sessions and make
no probe request.

OpenCode discovers the plugin automatically from `~/.config/opencode/plugins/provider-usage/`. If installed elsewhere,
add its directory to `plugins` in `opencode.json(c)`. The terminal and server parts were developed against OpenCode 2.4.1.

## OpenAI

**Sign in with ChatGPT** and **legacy Codex browser/device sign-in** use the active OpenCode OAuth connection for
`GET https://chatgpt.com/backend-api/wham/usage`. The plugin includes the account ID if supplied by OpenCode.
Redirects are disabled. The endpoint is not part of the public OpenAI API and may reject the credential.
HTTP 401/403 disables further direct reads for that connection for the life of the server cache; ordinary response
headers can still supply usage. `/provider-usage` shows the last direct HTTP status. You can also check
[ChatGPT usage settings](https://chatgpt.com/settings/usage).

The quota read is eligible when a top-level session is created or its task successfully finishes after using
a supported model. A session start reuses a reading for up to five minutes, and all reads are at least 30 seconds apart
per account. Sessions in different projects on the same OpenCode server share the request, result and cooldown
for their selected account. During top-level tasks using OpenAI, a shared timer checks freshness every two minutes.
A direct read is skipped if an account reading or request is less than two minutes old, or if backoff applies.
The timer stops when the last active task finishes or its plugin unloads.
Closing the first session does not cancel a shared read or queue a second one.
Both absolute and relative reset headers are supported. Quota headers from ordinary model responses update the shared
cache immediately, without waiting for task completion or polling. Unchanged readings do not trigger another footer
notification. If a partial reading omits the weekly window, the footer keeps its last known value.
Throttling keeps the last reading and honors `Retry-After`, with a
minimum two-minute error backoff.
Subagent execution, individual model/tool steps, and the local countdown never initiate a quota read.
When the reset time passes, the footer marks the reading as awaiting refresh rather than displaying 0%.

## Development

From `plugins/provider-usage/` with Node.js 24 or later:

```sh
npm ci
npm run check
```

`check` runs Prettier, ESLint, TypeScript, and offline unit tests. Run `npm run format` to apply the formatter.
The installed OpenTUI package is used for type checking; the running OpenCode TUI provides its own OpenTUI runtime.

To support another provider, implement `UsageProvider` and register it in `index.ts`. An account key should be
stable across token rotation and must not contain credentials. Return normalized windows with epoch-millisecond
reset timestamps, or omit `read` for providers that can only supply observations. The cache, lifecycle, RPC, and
footer share the same provider-neutral contract.
