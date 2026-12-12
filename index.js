import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Plugin } from "@opencode/plugin";
import { createOrchestrator } from "./orchestrator.js";

// Model choices are local configuration and must not be committed.
// Precedence: opencode.json plugin options > models.local.json > agent default.
const LOCAL_MODELS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "models.local.json");

function loadLocalModels() {
  try {
    const parsed = JSON.parse(fs.readFileSync(LOCAL_MODELS_FILE, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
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
  setup(ctx) {
    const user = ctx.options || {};
    const opts = { ...DEFAULTS, ...user };
    opts.models = { ...loadLocalModels(), ...(user.models || {}) };
    const orchestrate = createOrchestrator(ctx, opts);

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
