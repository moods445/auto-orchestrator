import { Rpc } from "@opencode/plugin/rpc";

// The agents the orchestrator spawns; models are stored per agent.
export const MODEL_AGENTS = ["planner", "executor", "verifier"];

const modelMap = {
  type: "object",
  properties: {
    planner: { type: "string" },
    executor: { type: "string" },
    verifier: { type: "string" },
  },
  additionalProperties: false,
};

export const AutoModels = Rpc.define({
  id: "auto-orchestrator.models",
  methods: {
    // Effective assignments ("" means "inherit agent/parent session model").
    get: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: { models: modelMap },
        required: ["models"],
        additionalProperties: false,
      },
    },
    // Set one agent's model; pass "" to clear the override.
    set: {
      input: {
        type: "object",
        properties: {
          agent: { type: "string" },
          model: { type: "string" },
        },
        required: ["agent", "model"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { models: modelMap },
        required: ["models"],
        additionalProperties: false,
      },
      errors: {
        invalid: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false,
        },
      },
    },
  },
  events: {},
});
