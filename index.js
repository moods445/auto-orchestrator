import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Plugin } from "@opencode/plugin";
import { createOrchestrator } from "./orchestrator.js";
import { AutoModels, MODEL_AGENTS } from "./rpc.js";

// Model choices are local configuration and must not be committed.
// Precedence: models.local.json > opencode.json options.models > agent default.
// The local file is what the TUI picker (/auto-model) writes, so it must win.
const LOCAL_MODELS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "models.local.json");

function readModelsFile() {
  try {
    const parsed = JSON.parse(fs.readFileSync(LOCAL_MODELS_FILE, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeModelsFile(models) {
  const clean = {};
  for (const agent of MODEL_AGENTS) {
    const value = models[agent];
    if (typeof value === "string" && value.trim()) clean[agent] = value.trim();
  }
  const tmp = `${LOCAL_MODELS_FILE}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(clean, null, 2)}\n`);
  fs.renameSync(tmp, LOCAL_MODELS_FILE);
  return clean;
}

const DEFAULTS = {
  maxConcurrent: 6,
  maxVerifyRounds: 3,
  requireGit: true,
  merge: "squash",
  onConflict: "stop",
  sessionTimeoutMs: 15 * 60 * 1000,
  askTimeoutMs: 5 * 60 * 1000,
  integrationCommand: "",
  models: {},
};

export default Plugin.define({
  id: "auto-orchestrator",
  async setup(ctx) {
    const user = ctx.options || {};
    const opts = { ...DEFAULTS, ...user };
    const optionsModels = user.models && typeof user.models === "object" ? user.models : {};

    const currentModels = () => {
      const local = readModelsFile();
      const refs = {};
      for (const agent of MODEL_AGENTS) {
        const value = local[agent] || optionsModels[agent];
        if (typeof value === "string" && value.trim()) refs[agent] = value.trim();
      }
      return refs;
    };
    const snapshot = () => {
      const models = {};
      for (const agent of MODEL_AGENTS) models[agent] = opts.models?.[agent] || "";
      return models;
    };

    opts.models = currentModels();
    // Re-read before every run so a picker change applies without a reload.
    opts.resolveModels = async () => {
      opts.models = currentModels();
      return opts.models;
    };

    const orchestrate = createOrchestrator(ctx, opts);

    if (typeof ctx.rpc?.register === "function") {
      await ctx.rpc.register(AutoModels, {
        get: async () => ({ models: snapshot() }),
        set: async (input, context) => {
          const agent = String(input?.agent || "");
          if (!MODEL_AGENTS.includes(agent)) {
            return context.error("invalid", "unknown agent", {
              message: `agent must be one of: ${MODEL_AGENTS.join(", ")}`,
            });
          }
          const model = String(input?.model || "").trim();
          if (model) {
            if (!/^[^\s/]+\/[^\s]+$/.test(model)) {
              return context.error("invalid", "bad model ref", {
                message: `model must be "provider/model", got: ${model}`,
              });
            }
            const listed = await ctx.model.list().catch(() => []);
            const available = Array.isArray(listed) ? listed : listed?.data || [];
            const known = new Set(
              available.map((m) => `${m.providerID}/${m.modelID ?? m.id}`),
            );
            if (known.size && !known.has(model)) {
              return context.error("invalid", "unknown model", {
                message: `model is not available at this location: ${model}`,
              });
            }
          }
          const next = { ...readModelsFile() };
          if (model) next[agent] = model;
          else delete next[agent];
          writeModelsFile(next);
          opts.models = currentModels();
          return { models: snapshot() };
        },
      });
    }

    ctx.command.transform((editor) => {
      // /auto runs in normal mode; /auto-debug runs the same pipeline with the
      // debug flow log + subagent boundary checks. Mode is fixed per invocation.
      const makeCommand = (name, description, debug) => ({
        name,
        description,
        execute: async ({ sessionID, prompt }) => {
          const text = typeof prompt?.text === "string" ? prompt.text.trim() : "";
          if (!text) {
            await ctx.session
              .synthetic({ sessionID, text: `[${name}] 用法：/${name} <任务描述>`, resume: false })
              .catch(() => {});
            return;
          }
          try {
            await orchestrate(sessionID, text, { debug });
          } catch (e) {
            // Early failures (not a git repo, dirty tree, ...) never reach the
            // title update at the end of run(), and the queued synthetic below
            // is invisible until the next user turn. Mirror the failure on the
            // session title so it is visible immediately, without waking an agent.
            if (typeof orchestrate.setFailureTitle === "function") {
              await orchestrate.setFailureTitle(sessionID).catch(() => {});
            } else {
              await ctx.session.update({ sessionID, title: "auto ❌" }).catch(() => {});
            }
            await ctx.session.synthetic({
              sessionID,
              text: `[${name}] 失败：${e?.message || String(e)}`,
              resume: false,
            }).catch(() => {});
          }
        },
      });

      editor.add(makeCommand("auto", "自动流水线：规划 → 按依赖并行执行 → 独立验收 → 合并（git worktree 隔离）", false));
      editor.add(makeCommand("auto-debug", "调试模式自动流水线：同 /auto，并记录流程事件、行级溯源与子代理越界核查", true));
    });
  },
});
