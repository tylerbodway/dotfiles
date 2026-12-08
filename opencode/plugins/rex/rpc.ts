import { Rpc } from "@opencode/plugin/rpc";

export const RexRpc = Rpc.define({
  id: "rex",
  methods: {
    inject: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          block: { type: "string" },
          server: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          injected: { type: "boolean" },
        },
        required: ["injected"],
        additionalProperties: false,
      },
    },
  },
  events: {},
});
