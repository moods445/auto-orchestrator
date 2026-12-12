import { Plugin } from "@opencode/plugin/tui";
import { AutoModels, MODEL_AGENTS } from "./rpc.js";

const AGENT_LABELS = {
  planner: "planner（规划）",
  executor: "executor（实现）",
  verifier: "verifier（验收）",
};

function modelRef(model) {
  return `${model.providerID}/${model.modelID ?? model.id}`;
}

export default Plugin.define({
  id: "auto-orchestrator.tui",
  setup(context) {
    // Slash command + palette entry; the work happens in two select dialogs.
    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "auto-orchestrator.models",
          title: "配置 /auto 各代理模型",
          group: "auto",
          palette: true,
          slash: { name: "auto-model" },
          run: async () => {
            const location = context.location ?? context.data.location.default();
            await context.data.location.model.sync(location).catch(() => {});
            const models = context.data.location.model.list(location) ?? [];

            let current;
            try {
              current = await context.client.rpc(AutoModels).get({});
            } catch (e) {
              context.ui.toast.show({
                title: "auto",
                message: `读取模型配置失败：${e?.message || e}`,
                variant: "error",
              });
              return;
            }

            const agent = await context.ui.dialog.select({
              title: "为哪个 /auto 代理设置模型？",
              options: MODEL_AGENTS.map((id) => ({
                title: AGENT_LABELS[id] || id,
                value: id,
                description: current.models?.[id] || "默认（继承 agent/父会话模型）",
              })),
            });
            if (!agent) return;

            const options = [
              {
                title: "默认（继承 agent / 父会话模型）",
                value: "",
                description: "清除该代理的本地覆盖",
                category: "默认",
              },
              ...models
                .filter((m) => (!m.type || m.type === "chat") && m.capabilities?.tools !== false)
                .map((m) => ({
                  title: m.name || m.modelID || m.id,
                  value: modelRef(m),
                  description: `${m.providerID} · ${m.modelID ?? m.id}`,
                  category: m.providerID,
                })),
            ];

            const chosen = await context.ui.dialog.select({
              title: `为 ${agent} 选择模型`,
              current: current.models?.[agent] || "",
              options,
              search: (query, items) => {
                const needle = String(query || "").toLowerCase();
                return items.filter((item) =>
                  `${item.title} ${item.description || ""} ${item.value}`.toLowerCase().includes(needle),
                );
              },
            });
            if (chosen === undefined) return;

            try {
              const saved = await context.client.rpc(AutoModels).set({ agent, model: chosen });
              context.ui.toast.show({
                title: "auto",
                message: `${agent} → ${saved.models?.[agent] || "默认"}（下次 /auto 生效）`,
                variant: "success",
              });
            } catch (e) {
              context.ui.toast.show({
                title: "auto",
                message: `保存失败：${e?.message || e}`,
                variant: "error",
              });
            }
          },
        },
      ],
    }));
  },
});
