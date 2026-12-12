# auto-orchestrator 功能说明

OpenCode V2 插件，把「规划 → 按依赖并行执行 → 独立验收 → 逐单元合并」做成**由代码持有计划**的确定性流水线。用一条 `/auto <任务>` 替代靠提示词临场编排的多 agent 流程。

- 插件 ID：`auto-orchestrator`
- 入口：`index.js`
- 运行时目录：注册命令的会话所在项目目录（`ctx.location.directory`）
- 版本：1.0.0

---

## 1. 它解决什么问题

提示词编排的 `/auto` 有三个结构性问题：

1. **计划在模型上下文里**：多轮之后会漂移、被压缩、无法复现。
2. **并发不可控**：模型自己决定派几个、什么时候派，容易超并发或串行。
3. **没有独立验收**：执行者自己说"完成"就算完成，越界改动和假完成无法拦截。

本插件把计划落到 `.agents/.plans/` 文件，把调度放进 JS，把验收交给独立会话，把合并收口成每单元一次 squash。**模型只做单元内的判断，不做流程判断。**

## 2. 设计原则

| 原则 | 实现 |
|---|---|
| 计划由代码持有 | `plan.json` + 每单元规格文件；DAG 由插件拓扑排序 |
| 写隔离 | 规划在根会话以临时会话权限限定 `.agents/.plans/**`；每个执行单元各自一个 git worktree |
| 验收独立 | verifier 会话只读核对，输出 `VERDICT` / `GAP_TYPE` |
| 失败可路由 | `PLAN_GAP` 回 planner 重拆，`IMPL_GAP` 回原 executor 修 |
| 合并可回滚 | 每单元一次 squash；冲突即停并保留现场 |
| 不打扰主会话 | 进度用 `resume:false` 的 synthetic 写收件箱，不唤醒主 agent |

## 3. 安装与启用

插件目录：

```text
auto-orchestrator/
├── package.json        # type=module, exports "." -> index.js
├── index.js            # 读取 options、注册 /auto、错误上报
├── orchestrator.js     # 规划 / 调度 / 执行 / 验收 / 合并
├── lib.js              # git、解析、等待、调试工具
├── README.md           # 快速上手
└── FEATURES.md         # 本文档
```

在全局或项目 `opencode.json(c)` 中加载：

```jsonc
{
  "plugins": [
    {
      "package": "./plugins/auto-orchestrator",
      "options": {
        "maxConcurrent": 6,
        "maxVerifyRounds": 3,
        "models": {
          "planner": "provider/model",
          "executor": "provider/model",
          "verifier": "provider/model"
        }
      }
    }
  ]
}
```

模型 ID 也可以放在插件目录下的 `models.local.json`（已加入 `.gitignore`，不会提交）：

```json
{
  "planner": "provider/model",
  "executor": "provider/model",
  "verifier": "provider/model"
}
```

优先级：`opencode.json` 的 `options.models` > `models.local.json` > agent 自身/父会话模型。三处都不配时，子会话不切换模型。

前置要求：

- 配置里必须存在 `planner`、`executor`、`verifier` 三个 agent（插件按名称创建子会话）。
- `executor` 需要编辑和 shell 工具；`verifier` 建议只读（插件提示词已禁止其改文件）。
- 目录必须是 **git 仓库**，且启动时工作区干净（含未跟踪文件）。
- 修改插件源码后，触摸 `opencode.json` 触发插件重载；配置改动本身也会自动重载。

## 4. 命令用法

在任意会话中输入：

```text
/auto 创建 calc.py，包含 add(a,b) 和 mul(a,b) 两个独立函数
/auto-debug 创建 calc.py，包含 add(a,b) 和 mul(a,b) 两个独立函数
```

- `/auto` 为正常模式；`/auto-debug` 为调试模式：跑同一条流水线，额外记录流程事件、行级溯源，并核查子代理越界。两者都没有模式参数。
- `/auto-model` 打开 TUI 选择器：先选代理（planner / executor / verifier），再从当前 location 可用、支持工具的 chat 模型中选模型（可搜索）。选「默认」清除该代理的覆盖。
- 选择保存到 `models.local.json`，每次 `/auto` 启动时重新读取，因此改完下一次运行即生效，不需要重载插件；只影响之后的运行。
- 任务描述会被转成任务 ID：`auto-YYYYMMDD-HHMMSS-<slug>`。
- 命令回调在服务端执行，不产生主会话的 agent 轮次。
- 空参数只会在收件箱写一条用法提示。
- 同一会话不要并发执行多个 `/auto`（收尾会改会话标题）；不同会话可并行，任务 ID 不同、worktree 不冲突。

## 5. 端到端流程

```mermaid
flowchart TD
  A["/auto 任务"] --> B{"git 仓库且干净?"}
  B -- 否 --> X["报错，写入收件箱"]
  B -- 是 --> C["主会话(plan)：只写计划"]
  C --> D[".agents/.plans + 计划提交"]
  D --> E{"单元规格齐全?"}
  E -- 否 --> F["planner 补写一次"]
  F --> E
  E -- 是 --> G["就绪单元按 maxConcurrent 分批"]
  G --> H["每单元 worktree：executor 实现"]
  H --> I["verifier：VERDICT / GAP_TYPE"]
  I -- "INCOMPLETE / PLAN_GAP" --> J["重规划或打回，≤ maxVerifyRounds"]
  J --> H
  I -- DONE --> K["scoped commit → squash 合并"]
  K --> L{"冲突?"}
  L -- 是 --> M["停止 + reset + 保留 worktree"]
  L -- 否 --> N["集成检查 → 合并提交"]
  N --> G
  G --> O["收尾：标题 ✅/❌ + 收件箱报告"]
```

### 5.1 前置检查

1. 若当前目录不是 git 仓库，自动执行 `git init`（`requireGit=false` 时改为直接报错）；随后检查是否有初始提交（`HEAD`）。
2. 若没有初始提交，用根会话（切到主代理 `plan`）的 `question` 工具询问用户是否创建空 commit（选项默认同意）：
   - 同意 → 自动创建 `auto: initial commit` 并继续；
   - 拒绝 / 超时（`askTimeoutMs`）/ 未确认 → 停止，标题显示失败状态，收件箱给出手动命令；
   - 表单中的跟踪文件不会被空 commit 带入，下一步的干净检查仍会拦截。
3. `git status --porcelain` 必须为空（忽略文件不算脏），否则拒绝启动，避免合并误伤。

### 5.2 规划阶段

- 规划由**交互会话本身**执行：插件把根会话切到主代理 `plan`（模型按 `models.planner` 切换），并临时下发会话权限（仅允许写 `.agents/.plans/**`，其余 edit 拒绝）；规划结束恢复原 agent、模型与权限。多次规划调用串行排队（共用同一根会话）。
- 只允许写：

```text
.agents/.plans/
├── .gitignore
├── <taskID>.md          # 计划索引
├── <taskID>.json        # 机器可读计划
└── <taskID>-<unitID>.md # 每个单元的规格
```

- 提示词严禁 planner 写实现文件、改仓库已有文件；会话权限也只放行 `.agents/.plans/**` 的 edit。
- 计划直接写在主仓库的 `.agents/.plans/`，不需要回拷。
- `.agents/.plans/.gitignore` 由插件统一重写为：

```gitignore
# 本目录存放 OpenCode 工作流生成的任务计划，非源码
*
!.gitignore
```

- 只提交 `.agents/.plans` 路径（实际入 git 的只有 `.gitignore`），避免把 planner 的越界产物带进计划提交。
- 若 `plan.json` 缺少某个单元的 `-U*.md`，自动让 planner 补写一轮；仍缺则任务失败并给出预期路径。
- 若桩单元没有在 `api` 字段给出公开接口清单，自动让 planner 补一轮；仍缺则任务失败。接口名在规划阶段冻结，执行单元不得改名或加别名。

### 5.3 DAG 调度与并发

- 读取 `plan.json`，校验：单元非空、ID 唯一、依赖存在、无自依赖、无环。
- 每轮筛选 `status=todo` 且所有依赖都已 `done` 的单元。
- 每批最多取 `maxConcurrent` 个，`Promise.all` 并行执行。
- 依赖未满足的剩余单元在结束时标记为 `failed: dependencies not satisfied`。
- 任一单元触发合并冲突后置 abort 标志：不再启动新单元，已在飞单元通过验收也不再合并。

### 5.4 单元执行

每个普通单元（`type` 不是 `verify`）：

1. 创建 worktree `auto-<taskID>-<unitID>`，从当前主分支状态检出。优先用托管 `ctx.worktree`；若它不可用（如本轮刚 `git init`、location 清单里还没有 source directory，报 `Worktree.SourceDirectoryNotFoundError`），回退到普通 `git worktree add --detach`（位于系统临时目录 `opencode-auto-worktrees/<repo目录名>/<name>`），后续提交/合并/删除走同一套 git 操作。
2. 分别创建 `exec:U*` 和 `verify:U*` 两个子会话，并 `move` 到该 worktree。
3. 第 1 轮：executor 读取自己的单元规格文件，实现并自测。
4. 每轮执行后：verifier 在**同一 worktree** 内独立读代码、`git diff`、跑测试证据，输出判定。
5. 通过后：按单元声明文件提交 → squash 合并回主分支 →（可选）集成检查 → 删除 worktree。

`type: "verify"` 的单元走轻量路径：不建 worktree、不派 executor，直接在主仓库用 verifier 按验收标准复核；通过即完成，失败则终止该单元。

### 5.5 验收协议

verifier 的最终回复必须包含独立行：

```text
VERDICT: DONE
```

或：

```text
VERDICT: INCOMPLETE
GAP_TYPE: PLAN_GAP | IMPL_GAP
<具体缺口列表>
```

路由规则：

| 判定 | 动作 |
|---|---|
| `DONE` | 进入合并 |
| `INCOMPLETE` + `IMPL_GAP` | 直接把缺口发回原 executor 继续修 |
| `INCOMPLETE` + `PLAN_GAP` | 先让 planner 只重写该单元规格与 `plan.json` 条目，同步后再交 executor |
| 无 `VERDICT` | 单元判失败，保留 worktree |
| 超过 `maxVerifyRounds` | 单元判失败，保留 worktree 与最后缺口 |

PLAN_GAP 重规划后会检查规格文件确实存在；重规划失败则单元失败，不继续空转。

### 5.6 合并语义

1. **单元提交只包含该单元声明的文件**（`unit.files`）：
   - 相对路径直接 stage；
   - worktree 内的绝对路径转成相对路径；
   - worktree 外的绝对路径丢弃；
   - `files` 为空时回退为 `git add -A`。
   这样可以避免 executor 产生的 `__pycache__`、临时脚本等进入合并。
2. 取 worktree 的 HEAD commit，在主仓库执行 `git merge --squash <sha>`。
   - 不使用 `auto/<task>/<unit>` 分支名：worktree 可能是 detached HEAD，分支名不一定存在。
3. 合并成功后先跑 `integrationCommand`（若配置），**再**提交；集成检查失败会 `git reset --hard` 回滚该单元，保留 worktree。
4. 提交使用 staged-only：若该单元结果已在主分支上（例如桩已满足实现），squash 没有差异，提交按 no-op 成功处理，不判失败。
5. 合并前再次检查主仓库干净；不干净则停止并保留 worktree。
6. 冲突：
   - 记录冲突文件；
   - `git reset --hard` 恢复主分支；
   - 置 abort 标志，后续单元不再合并；
   - 保留 worktree 现场，报告冲突文件。

### 5.7 收尾

- 成功的单元 worktree 在合并后立即删除。
- 会话标题改为 `auto ✅ n/m`（全部成功）或 `auto ❌ n/m`（有失败/中止）——这是不唤醒主会话也能立即看到的进度面。启动即失败（如非 git 仓库、工作区脏）时没有 `n/m`，命令回调直接把标题设为 `auto ❌`。
- 收件箱追加最终报告：`U1: done`、`U2: failed (原因)`。

## 6. 计划文件格式

`<taskID>.json`：

```json
{
  "taskID": "auto-20261212-160957-...",
  "goal": "一句话目标",
  "units": [
    {
      "id": "U1",
      "type": "stub",
      "goal": "建立模块与函数落点",
      "files": ["calc.py"],
      "acceptance": ["import calc 成功", "add/mul 可无参调用"],
      "deps": [],
      "api": [
        { "name": "add", "signature": "add(a, b) -> int", "note": "两数之和" },
        { "name": "mul", "signature": "mul(a, b) -> int", "note": "两数之积" }
      ],
      "contract": "模块 calc；add 返回和，mul 返回积；先占位后实现"
    },
    {
      "id": "U2",
      "type": "impl",
      "goal": "实现 add",
      "files": ["calc.py"],
      "acceptance": ["add(2,3) == 5"],
      "deps": ["U1"],
      "api": [{ "name": "add", "signature": "add(a, b) -> int", "note": "不得改名" }],
      "contract": "只改 add 函数体"
    }
  ]
}
```

约束：

- `id` 唯一；`deps` 必须指向存在的单元且不能成环。
- `files` 是合并时唯一允许进入提交的路径清单，必须写全。
- `api` 是跨单元公开接口契约：桩单元必须列全，impl 单元必须列出它实现/保持/新增的公开接口。每项为 `{name, signature, note}`（也接受 `"add(a,b) -> int"` 字符串）；执行与验收都以它为准，不得缺少、改名、加别名或新增未列出的公开入口。私有辅助函数不需要列出。
- 同文件的不同函数应拆成不同单元，并显式声明依赖以保证合并顺序；跨文件单元可并行。
- `type` 建议使用 `stub` / `impl` / `verify`；其他值按普通实现单元处理。
- `stub` 单元只能是空骨架（按目标语言写空函数/空类/空模块，配套配置只写键与空值）：执行提示词禁止其实现业务逻辑、禁止新增 `api` 外的公开入口；验收提示词对桩单元做负向核查（已返回最终结果，或 API 面与 `api` 不一致，判 `IMPL_GAP`）。桩的验收标准应包含「返回 None/空值，未实现最终行为」一类负向标准；最终行为由依赖它的 `impl` 单元补全。所有任务一律按编程类任务规划处理，不做任务类型校验。

每个单元必须有独立的 `<taskID>-<unitID>.md` 规格文件，内容包含目标、范围、契约、验收标准、依赖。

## 7. 配置项

| 选项 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `maxConcurrent` | number | `6` | 每批并行单元上限 |
| `maxVerifyRounds` | number | `3` | 单单元最多执行/验收轮次 |
| `requireGit` | boolean | `true` | `true` 时非仓库自动 `git init` 并询问空 commit；`false` 时直接报错 |
| `merge` | string | `"squash"` | 保留字段；当前固定 squash |
| `onConflict` | string | `"stop"` | 保留字段；当前固定停止并保留现场 |
| `sessionTimeoutMs` | number | `900000` | 单次 `ask` 的等待上限（含规划） |
| `askTimeoutMs` | number | `300000` | 等待用户确认创建空 commit 的上限 |
| `integrationCommand` | string | `""` | 每单元合并后执行的检查命令；失败回滚该单元 |
| `models.planner` | string | 未设置 | `provider/model`；未设置时用 agent/父会话模型 |
| `models.executor` | string | 未设置 | 同上 |
| `models.verifier` | string | 未设置 | 同上 |

说明：

- 仓库不内置任何模型 ID。模型属于本地配置：优先读插件目录的 `models.local.json`（`/auto-model` 写入，已 gitignore），没有再回落到 `opencode.json` 的 `options.models`。
- 优先级：`models.local.json` > `options.models` > 子会话继承。三项都缺省时子会话不切换模型。
- 每次 `/auto` 开始会重新解析上述配置，因此选择器改动无需重启或重载插件。
- `/auto-model` 由插件的 TUI 部分提供，经 RPC 写入服务端；TUI 与服务端分离时同样有效。首次加载 TUI 部分后需重开一次 TUI。
- `merge` / `onConflict` 是保留字段，当前行为固定；为兼容旧配置而保留。
- 文本日志（`OPENCODE_AUTO_DEBUG=1` 时写入 `/tmp/auto-orch.log`）对所有运行生效；结构化调试事件只由 `/auto-debug` 产生。

## 8. 会话与模型

```text
主会话（发起 /auto；规划阶段临时切到主代理 plan，结束恢复）
└── exec:U1 / verify:U1       U1 的 executor / verifier，位于 U1 worktree
└── exec:U2 / verify:U2       U2 的 executor / verifier，位于 U2 worktree
```

- 子会话都通过 `parentID` 挂在主会话下。
- 每次 `/auto` 开始时重新解析 `models.local.json` / `options.models`，再给子会话 `switchModel`；因此 `/auto-model` 的修改对下一次运行立即生效。
- 创建后先 `switchModel`，再 `move` 到目标目录。
- 子会话继承主会话的权限与沙箱策略；插件不额外提权。
- 单个 `ask` 的完成判定：`ctx.session.get` 返回 `outcome`，且 `time.idle` 晚于本轮用户消息的 `time.created`。新会话创建时已有旧的 idle 标记，不能用 `idle > busy` 判断。
- 若子会话弹出 question/form，插件抛出 `NEEDS_USER_INPUT` 并终止任务；需要用户回答后重跑。

## 9. 进度与结果可见性

进度消息使用：

```js
ctx.session.synthetic({ sessionID, text: "[auto] ...", resume: false })
```

为什么不用 `resume: true`：

- 它会启动主会话的一轮真实 agent 工作；
- 实测中主 agent 会并行重做任务并修改文件（例如自行创建 `alpha.py`），破坏隔离；
- 因此插件选择"只入收件箱、不唤醒"。

可见性：

- 详细进度与最终报告保存在会话收件箱，用户下一次与该会话交互时按序出现；
- 每次进度汇报都会同步刷新会话标题为 `<原标题> · auto ⏳ <最新进度>`（保留用户原会话名，TUI 标题栏/会话列表实时可见），结束时改为 `<原标题> · auto ✅ n/m` / `<原标题> · auto ❌ n/m`；重复运行不叠加后缀；
- 调试时可用 `GET /api/session/{sessionID}/inbox` 查看队列。

## 10. 失败与边界处理

| 场景 | 行为 |
|---|---|
| 非 git 仓库 | 自动 `git init`；无初始提交时用 question 询问是否创建空 commit（同意则继续，拒绝/超时则停止） |
| 工作区脏（含未跟踪） | 直接报错，不启动 |
| `plan.json` 缺失/非法 | 任务失败并报错 |
| 计划缺少单元规格 | 自动补写一次；仍缺则失败 |
| planner 提问 | 终止任务，抛出 `NEEDS_USER_INPUT` |
| 子会话超时 | 抛出超时错误，保留现场 |
| worktree 创建失败 | 该单元失败，其他单元继续 |
| verifier 无 VERDICT | 该单元失败，保留 worktree |
| 验收不通过 | 打回，最多 `maxVerifyRounds` 轮 |
| PLAN_GAP 重规划无效 | 该单元失败，不继续空转 |
| 合并冲突 | 停止后续合并、恢复主分支、保留 worktree |
| 合并前主仓库变脏 | 停止并保留 worktree（防误合并） |
| 集成检查失败 | 回滚该单元合并、保留 worktree、其他单元继续 |
| 单元 diff 为空 | 视为已完成（no-op 合并） |
| 命令回调抛错 | 收件箱写入 `[auto] 失败：...` 或 `[auto-debug] 失败：...` |

## 11. 调试（debug 模式）

开启：用 `/auto-debug <任务描述>` 执行（与 `/auto` 同一条流水线，仅本次运行启用调试）；服务进程设置 `OPENCODE_AUTO_DEBUG=1` 可只开文本日志。调试模式记录结构化事件流 + 边界核查：

- **事件流文件**：运行期间写在系统临时目录 `opencode-auto-debug/<repo目录名>/<taskID>.debug.jsonl`（避免弄脏工作区触发干净检查）；run 走到收尾时拷回 `.agents/.plans/<taskID>.debug.jsonl` 并 force-add 提交入 git（`auto(<id>): debug log`），提前抛错终止的运行只保留临时目录里的日志。每行一个 JSON 事件，含 `ts`。覆盖 `task.start/end`、`repo.gitInit`、`emptyCommit.ask/answered/timeout`、`plan.start/boundary/done/committed`、`unit.start`、`unit.boundary`（executor 改动 vs 声明清单）、`verifier.boundary`（验收期间工作区快照对比）、`unit.verdict`（含 override 标记）、`unit.lines`（每文件新增行范围 + 单元提交 SHA）、`unit.merged`、`unit.done/failed/mergeConflict`。
- **子代理越界判定**（仅 debug 模式）：executor 改动超出单元 `files` 声明，或 verifier 在验收期间改动源码文件，则该轮判定被覆盖为 `INCOMPLETE + IMPL_GAP` 并打回 executor。构建/测试产物不算改动：`__pycache__/`、`target/`、`node_modules/`、`dist/`、`build/`、`coverage/`、`.pytest_cache/`、`.mypy_cache/`、`.ruff_cache/`、`.next/`、`Cargo.lock`、`package-lock.json`、`pnpm-lock.yaml`、`yarn.lock`、`poetry.lock`、`uv.lock`、`.pyc`、`.DS_Store`；规划阶段同样记录越界文件（仅记录）。
- **行级溯源**：`unit.lines` 给出单元提交中每文件的新增行范围；合并后主仓库对应行由 squash 提交承载，可用 `git blame <merge提交>` 精确定位到单元。
- **入 git**：run 正常走到收尾时，debug 日志会被 force-add 提交（`auto(<id>): debug log`），因为计划目录默认被忽略；提前抛错终止的运行只保留本地日志文件。
- 文本日志：`/tmp/auto-orch.log`（`ask` 开始/提示时间戳/轮询/context 长度/文本长度，以及每条结构化事件）。
- 语法检查：注意 `node --check` 不查 ESM 解析问题，用真加载验证：`node -e "import('./orchestrator.js')"`。
- 查看会话树：`GET /api/session?parentID=<rootSessionID>`。
- 查看收件箱：`GET /api/session/<rootSessionID>/inbox`。

## 12. 已知限制

- 端到端实测覆盖 2 个单元的并行；`maxConcurrent` 大于 2 的截断逻辑存在但未用 7+ 单元实测。
- 合并成功/冲突检测、空 diff、白名单提交有单元级验证；真实的「冲突停止」和「集成检查回滚」未做完整端到端演练。
- 进度消息在下一次用户交互前不可见；这是避免唤醒主会话的取舍。
- 会话标题会被写入最终状态，不会恢复原标题。
- 计划只做结构校验；单元拆分质量、验收标准是否合理仍取决于 planner/verifier。
- 不提供每单元独立权限沙箱；子会话继承主会话权限。
- `unit.files` 是合并白名单：planner 漏写文件会导致该文件不进入提交（验收阶段通常会暴露）。
- 非 git 仓库会自动 `git init` 并询问空 commit；若目录里已有未跟踪文件，空 commit 不会带入它们，随后会被干净检查拦下，需先处理这些文件。
- 空 commit 确认走子代理的 `question` 工具，答案只能在 TUI 里点选，没有公开的无头应答 API；无头测试只能验证到「已提问、等待中」以及拒绝/超时分支，同意分支下游（空 commit + 完整流水线）已分别验证。

## 13. 验证方法（冒烟）

在一个临时 git 仓库中：

```bash
mkdir /tmp/auto-smoke && cd /tmp/auto-smoke
git init && git commit --allow-empty -m init
# 在 OpenCode 里对该目录开会话，执行：
/auto 创建 alpha.py（a1、a2 两个独立函数）和 beta.py（b1、b2 两个独立函数），互不依赖
```

检查点：

1. `.agents/.plans/` 下有 `.md`、`.json`、`-U*.md` 和 `.gitignore`。
2. 批处理内两个 executor 的 `busy` 时间区间重叠（真并行）。
3. 每个单元一次 `merge U*` 提交，且只含该单元的文件。
4. 计划提交只含 `.agents/.plans/.gitignore`。
5. 主会话 `context` 为空（未被唤醒），标题为 `auto ✅ n/m`。
6. 成功单元的 worktree 已删除；收件箱有完整进度与最终报告。

## 14. 维护提示

- 改验收协议：同时改 `verifierPrompt`、`parseVerdict`、`runUnit` 路由，否则判定会解析失败。
- 改计划格式：同时改 `planPrompt`、`readPlan`（`_file` 命名）、`validatePlan`。
- 改合并策略：改 `gitCommit`（白名单 stage）、`gitMergeSquash`、`gitCommitStaged` 三处，并补对应测试。
- 改等待逻辑：保持"新 idle 必须晚于本轮用户消息"的不变量，否则会退化为读到上一轮结果。
- 不要把进度消息改回 `resume: true`：会唤醒主 agent 并重复执行任务。
