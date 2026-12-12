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
  debug: false,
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
      editor.add({
        name: "auto",
        description: "自动流水线：规划 → 按依赖并行执行 → 独立验收 → 合并（git worktree 隔离）",
        execute: async ({ sessionID, prompt }) => {
          const text = typeof prompt?.text === "string" ? prompt.text.trim() : "";
          if (!text) {
            await ctx.session.synthetic({ sessionID, text: "[auto] 用法：/auto <任务描述>", resume: false }).catch(() => {});
            return;
          }
          try {
            await orchestrate(sessionID, text);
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
              text: `[auto] 失败：${e?.message || String(e)}`,
              resume: false,
            }).catch(() => {});
          }
        },
      });

      editor.add({
        name: "auto-debug",
        description: "开关 /auto 调试模式：/auto-debug [on|off]，无参数切换",
        execute: async ({ sessionID, prompt }) => {
          const arg = (typeof prompt?.text === "string" ? prompt.text.trim().toLowerCase() : "").split(/\s+/)[0] || "";
          let enabled;
          if (arg === "on" || arg === "true" || arg === "1") enabled = true;
          else if (arg === "off" || arg === "false" || arg === "0") enabled = false;
          else enabled = !opts.debug;
          if (typeof orchestrate.setDebugMode === "function") {
            await orchestrate.setDebugMode(enabled).catch(() => {});
          } else {
            opts.debug = enabled;
          }
          const state = enabled ? "on" : "off";
          try {
            const got = await ctx.session.get({ sessionID }).catch(() => null);
            const info = got && typeof got === "object" && "data" in got ? got.data : got;
            let t = typeof info?.title === "string" ? info.title.trim() : "";
            t = t.replace(/ · debug:(on|off)$/, "");
            const base = t && !t.startsWith("auto ") && !t.startsWith("auto ⏳") && !t.startsWith("auto ✅") && !t.startsWith("auto ❌") ? t : "";
            const title = base ? `${base} · debug:${state}` : `debug:${state}`;
            await ctx.session.update({ sessionID, title: title.slice(0, 100) }).catch(() => {});
          } catch {}
          await ctx.session
            .synthetic({ sessionID, text: `[auto] debug 已${enabled ? "开启" : "关闭"}（对后续 /auto 生效）`, resume: false })
            .catch(() => {});
        },
      });
    });
  },
});
