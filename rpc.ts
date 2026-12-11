import { Rpc } from "@opencode/plugin/rpc"

const providerID = { type: "string", minLength: 1 }
const timestamp = { type: "number", minimum: 0 }

const object = (properties: Record<string, unknown>) => ({
  type: "object" as const,
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
})

const nullable = (schema: object) => ({ anyOf: [schema, { type: "null" }] })

export const ProviderUsage = Rpc.define({
  id: "provider-usage",
  methods: {
    diagnostic: {
      input: object({ sessionID: { type: "string", minLength: 1 } }),
      output: object({ message: { type: "string" } }),
    },
    status: {
      input: object({ providerID }),
      output: object({
        name: nullable({ type: "string" }),
        state: { enum: ["waiting", "unavailable", "ready", "stale"] },
        snapshot: nullable(
          object({
            updatedAt: timestamp,
            windows: {
              type: "array",
              items: {
                ...object({
                  label: { type: "string" },
                  usedPercent: { type: "number", minimum: 0, maximum: 100 },
                  resetsAt: nullable(timestamp),
                  retained: { type: "boolean" },
                }),
                required: ["label", "usedPercent", "resetsAt"],
              },
            },
          }),
        ),
      }),
    },
  },
  events: { changed: { schema: object({ providerID }) } },
})
