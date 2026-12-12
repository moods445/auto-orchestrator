# auto-orchestrator

OpenCode V2 插件：把「规划 → 并行执行 → 独立验收 → 合并」做成确定性流水线，替代靠提示词临场编排的 `/auto`。

> 完整功能说明见 [FEATURES.md](./FEATURES.md)（流程、计划格式、验收协议、合并语义、失败处理、已知限制）。

## 使用

在**任意 git 仓库**的 OpenCode 会话里：

```text
/auto <任务描述>        # 正常模式：跑完整流水线
/auto-debug <任务描述>  # 调试模式：同 /auto，额外记录流程事件、行级溯源与子代理越界核查
/auto-model            # 在 TUI 弹窗中设置 planner / executor / verifier 使用的模型
```

`/auto-model` 是 TUI 插件提供的选择器（两级弹窗，可按名称搜索模型）。选择保存到插件目录的 `models.local.json`，**下次 `/auto` 生效**，无需重载插件。首次新增 TUI 部分后需要重开一次 TUI 才会出现该命令。

要求：

- 所有任务一律按编程类任务处理，不做类型校验。
- 工作区干净（包括没有未跟踪文件），否则直接报错，不做降级。
- 当前目录不是 git 仓库时自动 `git init`，并询问是否创建空 commit（作为初始基线）；拒绝则停止。

任务结束后，各单元状态与失败原因会写入会话收件箱；会话标题会变成 `auto ✅ n/m` 或 `auto ❌ n/m`。

## 流程

1. **规划**：交互会话本身切到主代理 `plan` 执行规划，只允许写 `.agents/.plans/`，结束恢复原 agent/模型/权限；公开接口名与签名在 `api` 字段冻结，桩单元未给 `api` 会自动补一轮；若漏写单元规格文件，同样自动补一轮。
2. **DAG 分批**：按 `deps` 拓扑排序，每次取就绪单元，硬性截断到 `maxConcurrent` 个并发。
3. **单元隔离**：每个单元一个 worktree。executor 只按自己的单元规格文件实现并自测。
4. **独立验收**：verifier 在**同一 worktree** 内独立读代码/git diff/测试证据，回复必须是
   `VERDICT: DONE` 或 `VERDICT: INCOMPLETE` + `GAP_TYPE: PLAN_GAP|IMPL_GAP`。
5. **打回**：`PLAN_GAP` 先让 planner 重写该单元规格再让 executor 重做；`IMPL_GAP` 直接让 executor 修。最多 `maxVerifyRounds` 轮。
6. **合并**：`DONE` 后把 worktree 的提交 squash 合并回主分支（每单元一次提交），随后删除该 worktree。单元提交只包含该单元 `files` 声明的文件，执行器产生的缓存或越界文件不会进入合并。
7. **冲突**：合并冲突时停止后续合并、`git reset --hard` 主分支、保留 worktree 现场并报告；其他在飞单元不再合并。

## 产物

```text
.agents/.plans/
  .gitignore          # 忽略目录内容，仅此文件入库
  <taskID>.md         # 计划索引
  <taskID>.json       # 机器可读计划
  <taskID>-<unit>.md  # 每个单元的规格（契约、范围、验收标准）
```

## 选项（`opencode.json` 的 `plugins[].options`）

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `maxConcurrent` | `6` | 同时运行的单元数上限 |
| `maxVerifyRounds` | `3` | 单单元最多验收轮次 |
| `sessionTimeoutMs` | `900000` | 子会话单轮超时 |
| `askTimeoutMs` | `300000` | 等待用户确认创建空 commit 的上限 |
| `integrationCommand` | `""` | 每单元合并后执行的集成检查命令；失败则该单元判失败并保留 worktree |
| `models.planner` / `.executor` / `.verifier` | 未设置 | `provider/model`；`models.local.json`（被 `/auto-model` 写入，已 gitignore）优先，其次 `opencode.json` 的 `options.models` |
| `requireGit` / `merge` / `onConflict` | `true` / `squash` / `stop` | `requireGit` 控制非仓库时自动 init 还是报错；其余为保留字段 |

## 行为说明

- 进度/结果用 `resume: false` 的 synthetic 消息写入会话收件箱，**不会唤醒用户会话**（唤醒会触发一轮真实 agent 工作，重复甚至改动文件）。这些消息在用户下一次交互时按序显示；会话标题提供即时的最终状态。
- 调试：用 `/auto-debug <任务描述>` 以调试模式跑同一条流水线，记录结构化事件流并做子代理越界核查，详见 FEATURES §11。仅需文本日志时设置 `OPENCODE_AUTO_DEBUG=1`，写入 `/tmp/auto-orch.log`。
- 计划文件不会自动删除；确认无用后可手动删除 `.agents/.plans/`。
