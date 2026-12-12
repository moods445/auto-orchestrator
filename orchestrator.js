import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as L from "./lib.js";

const HOT_ZONE_RULE =
  "不要修改共享热区（import 区、模块/路由注册、清单文件、文件末尾插入点）；这些已由桩单元预先写好。只改你单元文件里列出的文件与函数体。";

export function createOrchestrator(ctx, opts) {
  let rootSessionID;
  let rootBaseTitle = "";
  const rootDir = ctx.location.directory;
  const projectID = ctx.location.project?.id;
  const timeout = opts.sessionTimeoutMs ?? 15 * 60 * 1000;

  // Keep the user's original session title and mirror auto status as a suffix:
  // "<original> · auto ⏳ <progress>" / "<original> · auto ✅ n/m".
  // A previous run's auto title is dropped so reruns don't stack suffixes.
  function titleWith(status, detail) {
    const base = rootBaseTitle && !rootBaseTitle.startsWith("auto ") && !rootBaseTitle.startsWith("auto ⏳") && !rootBaseTitle.startsWith("auto ✅") && !rootBaseTitle.startsWith("auto ❌")
      ? rootBaseTitle
      : "";
    const suffix = detail ? `auto ${status} ${detail}` : `auto ${status}`;
    return (base ? `${base} · ${suffix}` : suffix).slice(0, 100);
  }

  const report = async (text) => {
    if (!rootSessionID) return;
    // Title is the only surface visible in the TUI without waking an agent
    // turn, so mirror the latest progress there as well as in the inbox.
    const oneLine = String(text).split("\n")[0].replace(/\s+/g, " ").trim().slice(0, 48);
    await ctx.session.update({ sessionID: rootSessionID, title: titleWith("⏳", oneLine) }).catch(() => {});
    try {
      // Never wake the user's session: a resuming synthetic message would start
      // a real agent turn that duplicates (and can mutate) the orchestrated work.
      await ctx.session.synthetic({ sessionID: rootSessionID, text: `[auto] ${text}`, resume: false });
    } catch {}
  };

  async function spawn(agent, modelRef, title, directory) {
    const s = await ctx.session.create({ title, parentID: rootSessionID, agent });
    const m = L.parseModel(modelRef || opts.models?.[agent]);
    if (m) await ctx.session.switchModel({ sessionID: s.id, model: m });
    if (directory) await ctx.session.move({ sessionID: s.id, directory });
    return s;
  }

  // --- debug mode: structured flow log + boundary enforcement ------------
  // Debug state is per run (not shared): /auto and /auto-debug can run
  // concurrently in the same location with different modes.
  async function dlog(dbg, event, data = {}) {
    if (!dbg?.enabled || !dbg.path) return;
    const line = JSON.stringify({ ts: new Date().toISOString(), event, ...data });
    L.trace(line);
    try {
      await fs.mkdir(path.dirname(dbg.path), { recursive: true });
      await fs.appendFile(dbg.path, line + "\n");
    } catch {}
  }

  function declaredFiles(unit, baseDir) {
    return (unit.files || [])
      .map((f) => {
        if (!path.isAbsolute(f)) return f;
        const rel = path.relative(baseDir, f);
        return rel && !rel.startsWith("..") ? rel : null;
      })
      .filter(Boolean);
  }

  const ARTIFACT_PREFIXES = [
    "__pycache__/", "target/", "node_modules/", ".pytest_cache/", ".mypy_cache/",
    ".ruff_cache/", "dist/", "build/", "coverage/", ".next/",
  ];
  const ARTIFACT_NAMES = [
    "Cargo.lock", "package-lock.json", "pnpm-lock.yaml", "yarn.lock",
    "poetry.lock", "uv.lock", ".DS_Store",
  ];
  function isArtifactPath(p) {
    return (
      ARTIFACT_PREFIXES.some((x) => p.startsWith(x)) ||
      ARTIFACT_NAMES.includes(path.basename(p)) ||
      p.endsWith(".pyc")
    );
  }

  // Planning is done by the interactive (root) session itself, switched to
  // the primary `plan` agent for the duration of the ask. The built-in plan
  // agent may only edit ~/.opencode/plan/*, so session-scoped permissions
  // temporarily allow writing `.agents/.plans/**` (deny everything else).
  // Original agent and permissions are restored afterwards. Asks are
  // serialized because they all share the one root session.
  let plannerChain = Promise.resolve();
  function askPlanner(text, timeoutMs) {
    const task = async () => {
      const info = L.unwrap(await ctx.session.get({ sessionID: rootSessionID }).catch(() => null));
      const prevAgent = info?.agent;
      const prevPerms = info?.permissions;
      const prevModel = info?.model;
      await ctx.session.switchAgent({ sessionID: rootSessionID, agent: "plan" }).catch(() => {});
      const planModel = L.parseModel(opts.models?.planner);
      if (planModel) await ctx.session.switchModel({ sessionID: rootSessionID, model: planModel }).catch(() => {});
      const planDir = path.join(rootDir, ".agents", ".plans");
      await ctx.session
        .update({
          sessionID: rootSessionID,
          permissions: [
            { action: "edit", resource: "*", effect: "deny" },
            { action: "edit", resource: path.join(planDir, "**"), effect: "allow" },
            { action: "edit", resource: ".agents/.plans/**", effect: "allow" },
            { action: "edit", resource: ".agents/.plans/*", effect: "allow" },
          ],
        })
        .catch(() => {});
      try {
        return await ask({ id: rootSessionID }, text, timeoutMs);
      } finally {
        if (prevAgent && prevAgent !== "plan") {
          await ctx.session.switchAgent({ sessionID: rootSessionID, agent: prevAgent }).catch(() => {});
        }
        if (planModel && prevModel?.providerID && prevModel?.id) {
          await ctx.session
            .switchModel({ sessionID: rootSessionID, model: { providerID: prevModel.providerID, id: prevModel.id } })
            .catch(() => {});
        }
        await ctx.session.update({ sessionID: rootSessionID, permissions: prevPerms ?? [] }).catch(() => {});
      }
    };
    const p = plannerChain.then(task, task);
    plannerChain = p.catch(() => {});
    return p;
  }

  // Managed worktrees first; plain git worktree fallback when ctx.worktree
  // cannot serve the location yet (e.g. repo was git-init'ed in this same run
  // and the saved project inventory has no source directory).
  function fallbackWtDir(name) {
    return path.join(os.tmpdir(), "opencode-auto-worktrees", path.basename(rootDir) || "project", name);
  }

  async function createWorktree(name, branch) {
    let ctxError = "";
    if (projectID) {
      for (const input of [
        { projectID, name, ...(branch ? { branch } : {}) },
        { projectID, name },
      ]) {
        try {
          const wt = await ctx.worktree.create(input);
          if (wt?.directory) return { directory: wt.directory, managed: true };
        } catch (e) {
          ctxError = e?._tag || e?.message || String(e);
        }
      }
    } else {
      ctxError = "no projectID for this location";
    }
    const dir = fallbackWtDir(name);
    await fs.mkdir(path.dirname(dir), { recursive: true });
    await L.gitWorktreeRemove(rootDir, dir);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    try {
      await L.gitWorktreeAdd(rootDir, dir);
    } catch (e) {
      throw new Error(`ctx.worktree failed (${ctxError}); git worktree fallback failed: ${e?.message || e}`);
    }
    await report(`托管 worktree 不可用（${ctxError}），已回退到普通 git worktree：${dir}`);
    return { directory: dir, managed: false };
  }

  async function removeWorktree(wt) {
    if (!wt?.directory) return;
    if (wt.managed && projectID) {
      try {
        await ctx.worktree.remove({ projectID, directory: wt.directory, force: false });
        return;
      } catch {}
    }
    await L.gitWorktreeRemove(rootDir, wt.directory);
    await fs.rm(wt.directory, { recursive: true, force: true }).catch(() => {});
  }

  async function ask(session, text, timeoutMs) {
    L.trace(`ask start ${session.id}`);
    const inbox = L.unwrap(await ctx.session.prompt({ sessionID: session.id, text }));
    const mark = inbox?.time?.created;
    L.trace(`ask prompted ${session.id} mark=${mark}`);
    await L.waitForIdle(ctx, session.id, timeoutMs ?? timeout, mark);
    L.trace(`ask idle ${session.id}`);
    const result = await ctx.session.context({ sessionID: session.id }).catch(() => []);
    const msgs = L.unwrap(result) || [];
    L.trace(`context ${session.id} shape=${Array.isArray(msgs) ? `array:${msgs.length}` : JSON.stringify(Object.keys(msgs)).slice(0, 200)}`);
    const out = L.lastAssistantText(msgs, mark);
    L.trace(`ask done ${session.id} textlen=${out.length}`);
    return out;
  }

  async function planPrompt(taskText, id, dir) {
    return [
      "你是规划阶段的主代理（plan），当前就是用户正在交互的会话本身。",
      `任务ID：${id}（必须使用这个 ID 作为文件名）。`,
      `你只能写入 \`.agents/.plans/\` 下的计划文件，不得创建或修改任何其他文件。`,
      "",
      "硬约束：",
      "- 只描述要达成什么、范围、依赖、怎么算完成；禁止贴函数体/实现代码、行号、具体改法、grep 命令。",
      "- 跨单元公开接口必须定死：在 `api` 字段列出精确的标识符与签名（只给接口，不给实现）。桩单元必须列全；impl 单元必须列出它实现/保持/新增的公开接口（通常从桩单元拷贝名称与签名）。私有辅助函数不列，由执行单元自行决定。",
      "- `api` 每项写成 {\"name\":\"add\",\"signature\":\"add(a, b) -> int\",\"note\":\"可选说明\"}；签名可省略，但 name 必须有。后续单元只能实现/沿用这些名称，不得改名或加别名。",
      "- 拆成最小可执行单元：每项含 ID/目标/改动范围/验收标准(行为结果)/依赖。",
      "- `deps` 只能填单元 ID 本身（如 `\"U1\"`），不要带冒号或说明文字；依赖原因写到 `contract` 字段。",
      "- 最大化并行；只有真实产物依赖或同文件冲突才声明依赖；依赖必须拓扑排序。",
      "- 优先「先立桩、后实现」：共享 import/注册/清单等热区由桩单元预先写好；桩只写规格 `api` 里的空函数，不要求正式实现。",
      "- 桩单元必须是**空骨架**（所有任务一律按编程类任务处理）：按目标语言写空函数/空类/空模块（如 `pass`、`return None`、`{}` 等惯用占位），配套配置文件只写键与空值结构；不得包含业务逻辑、不得返回/产生最终业务结果、不得新增 `api` 之外的公开入口或别名。桩的验收标准必须包含一条负向标准，如「调用返回 None/空值，未实现最终行为」——只写结构性标准（存在/可导入/可调用）是不合格的。",
      "- 桩单元要写明契约（以 `api` 为准确清单，职责与数据形状写在 `contract`），后续实现单元依赖桩单元但彼此可并行。",
      "",
      "必须只写入以下文件（绝对路径）：",
      `- \`${dir}/${id}.md\`：索引（任务目标、单元清单、拓扑顺序、非目标）。`,
      `- \`${dir}/${id}.json\`：机器可读计划，格式为 {"taskID":"${id}","goal":"...","units":[{"id":"U1","type":"stub|impl","goal":"...","files":["..."],"acceptance":["..."],"deps":[],"api":[{"name":"add","signature":"add(a, b) -> int","note":""}],"contract":"..."}]}。`,
      `- \`${dir}/${id}-<单元ID>.md\`：每个单元一个独立规格文件（例如 \`${id}-U1.md\`），内容含该单元的目标、改动范围、契约（公开接口以 api 为准，逐项列出名称与签名）、验收标准、依赖。units 里每个单元都必须有对应的文件。`,
      `- \`${dir}/.gitignore\`：注释说明目录用途，随后两行 \`*\` 和 \`!.gitignore\`。`,
      "",
      "不要创建任何实现文件（.py/.js 等），不要修改仓库里任何已存在的文件。",
      "如果需求有歧义需要问用户，使用 question 工具。",
      "",
      `任务：${taskText}`,
    ].join("\n");
  }

  async function executorPrompt(unit, taskText, planPath, attempt, gaps) {
    const isStub = String(unit.type || "").toLowerCase() === "stub";
    const apiText = (unit.api || [])
      .map((a) => `- ${a.signature ? `${a.name}：${a.signature}` : a.name}${a.note ? `（${a.note}）` : ""}`)
      .join("\n");
    return [
      "你是执行子 agent，只完成分配给你的一个最小可执行单元。",
      `任务ID：${unit._taskID}；单元：${unit.id}（${unit.type || "impl"}）。`,
      `单元规格文件：${unit._file}`,
      `原始任务：${taskText}`,
      `依赖单元：${(unit.deps || []).join(", ") || "无"}`,
      "",
      HOT_ZONE_RULE,
      apiText ? `【公开接口契约】本单元的公开入口以以下清单为准，名称与签名不得改动；不得缺少清单内入口，禁止新增别名或未列出的公开 API：\n${apiText}` : "",
      isStub
        ? "【桩单元硬约束】本单元只创建空骨架：按目标语言写空函数/空类/空模块（`pass`、`return None`、`{}` 等惯用占位），配套配置文件只写键与空值。只实现上面列出的公开入口，禁止新增别名/兼容入口/未列出的公开 API。禁止实现任何业务逻辑，禁止返回最终业务结果，后续 impl 单元会补全。越界实现会被 verifier 判 IMPL_GAP 打回。"
        : "只实现规格描述的行为；已存在的公开接口不得改名或加别名，新增公开接口必须已在规格 api 中列出。",
      "只读取自己的单元文件，不要读其他单元文件。完成后运行相关自测。",
      "如果工具失败或无法完成，如实说明，不要假装完成。最终是否完成由独立 verifier 判定。",
      attempt > 1 ? `\n这是第 ${attempt} 轮。verifier 指出的缺口：\n${gaps || ""}` : "",
    ].filter(Boolean).join("\n");
  }

  async function verifierPrompt(unit, executorSummary, attempt) {
    const isStub = String(unit.type || "").toLowerCase() === "stub";
    const apiText = (unit.api || [])
      .map((a) => `- ${a.signature ? `${a.name}：${a.signature}` : a.name}${a.note ? `（${a.note}）` : ""}`)
      .join("\n");
    return [
      "你是独立验收 agent，只核对一个最小可执行单元是否真的完成。",
      `单元规格文件：${unit._file}`,
      `执行方自述：\n${executorSummary || "(empty)"}`,
      "",
      apiText ? `【公开接口契约】只允许以下公开入口，名称与签名必须一致：\n${apiText}` : "",
      "独立读取实际代码、git diff 和测试证据，逐条核对验收标准；同时检查是否改动了单元范围外的文件或共享热区。",
      isStub
        ? "【桩单元负向核查】桩只能是空骨架（空函数/空类/空模块、空配置值）。若已包含业务逻辑或已返回最终业务结果，即使结果正确也必须判 VERDICT: INCOMPLETE + GAP_TYPE: IMPL_GAP，缺口写明越界位置。公开 API 面必须与规格 api 完全一致：多一个别名/兼容入口、少一个列出的入口、或改动名称/签名，都判 IMPL_GAP。"
        : "若缺少规格 api 列出的入口、改动已定公开接口、增加别名，或新增了未列出的公开入口，判 IMPL_GAP。",
      "不要修改任何文件，不要采信执行方自述。",
      attempt > 1 ? `这是第 ${attempt} 轮复核。` : "",
      "最终回复必须严格包含：",
      "`VERDICT: DONE` 或 `VERDICT: INCOMPLETE`",
      "若 INCOMPLETE，下一行写 `GAP_TYPE: PLAN_GAP` 或 `GAP_TYPE: IMPL_GAP`，再用列表写具体缺口。",
      "PLAN_GAP 表示计划本身有问题（目标不清、依赖错误、验收标准不可达）；IMPL_GAP 表示计划没问题但实现没做到。",
    ].filter(Boolean).join("\n");
  }

  async function readPlan(id) {
    const p = path.join(rootDir, ".agents", ".plans", `${id}.json`);
    const raw = await fs.readFile(p, "utf8");
    const plan = L.validatePlan(JSON.parse(raw));
    for (const u of plan.units) {
      u._taskID = id;
      u._file = path.join(rootDir, ".agents", ".plans", `${id}-${u.id}.md`);
    }
    return plan;
  }

  // The planner runs in its own worktree; only plan artifacts may reach the repo.
  // The plugin owns this file: a malformed planner .gitignore would leak plan
  // files into commits and break the clean-tree check before merging.
  async function writePlansGitignore() {
    const to = path.join(rootDir, ".agents", ".plans");
    await fs.mkdir(to, { recursive: true });
    await fs.writeFile(
      path.join(to, ".gitignore"),
      "# 本目录存放 OpenCode 工作流生成的任务计划，非源码\n*\n!.gitignore\n",
    );
  }

  async function missingUnitFiles(plan) {
    const missing = [];
    for (const u of plan.units) {
      const ok = await fs.access(u._file).then(() => true, () => false);
      if (!ok) missing.push(u.id);
    }
    return missing;
  }

  // Stub units define the cross-unit interface, so they must pin public names.
  function unitsMissingApi(plan) {
    return plan.units
      .filter((u) => String(u.type || "").toLowerCase() === "stub" && (!Array.isArray(u.api) || u.api.length === 0))
      .map((u) => u.id);
  }

  async function runUnit(unit, ctxState) {
    const st = ctxState.get(unit.id);
    let wt;
    let executor;
    let verifier;
    if (ctxState.abort.reason) {
      st.status = "failed";
      st.error = `skipped: ${ctxState.abort.reason}`;
      return;
    }
    // A "verify" unit checks the merged repo; no worktree, no executor, no merge.
    if (String(unit.type || "").toLowerCase() === "verify") {
      const check = await spawn("verifier", opts.models?.verifier, `verify:${unit.id}`, rootDir);
      const verdictText = await ask(check, await verifierPrompt(unit, "(verify unit: no executor)", 1));
      const v = L.parseVerdict(verdictText);
      if (v.verdict === "DONE") {
        st.status = "done";
        st.commit = await L.gitHead(rootDir).catch(() => "");
        await report(`${unit.id} 校验单元通过`);
      } else {
        st.status = "failed";
        st.error = `verify unit: ${v.verdict === "INCOMPLETE" ? v.raw.slice(0, 300) : "no verdict"}`;
        await report(`${unit.id} 校验单元未通过\n${st.error}`);
      }
      return;
    }
    try {
      wt = await createWorktree(
        `auto-${ctxState.taskID}-${unit.id}`,
        `auto/${ctxState.taskID}/${unit.id}`,
      );
    } catch (e) {
      st.status = "failed";
      st.error = `worktree create failed: ${e?.message || e}`;
      await report(`${unit.id} 创建 worktree 失败: ${st.error}`);
      return;
    }
    st.worktree = wt.directory;
    st.branch = `auto/${ctxState.taskID}/${unit.id}`;
    await dlog(ctxState.dbg, "unit.start", {
      unit: unit.id, type: unit.type || "impl", worktree: wt.directory,
      files: declaredFiles(unit, wt.directory), deps: unit.deps || [], api: unit.api || [],
    });
    await report(`${unit.id} 开始执行（worktree: ${wt.directory}）`);

    executor = await spawn("executor", opts.models?.executor, `exec:${unit.id}`, wt.directory);
    verifier = await spawn("verifier", opts.models?.verifier, `verify:${unit.id}`, wt.directory);

    let summary = "";
    let gaps = "";
    let gapType = "IMPL_GAP";

    for (let round = 1; round <= opts.maxVerifyRounds; round++) {
      st.rounds = round;
      let current = unit;
      if (round === 1) {
        summary = await ask(executor, await executorPrompt(unit, ctxState.taskText, unit._file, 1, ""));
      } else if (gapType === "PLAN_GAP") {
        await askPlanner([
          `单元 ${unit.id} 的验收判定为 PLAN_GAP，请只更新该单元的计划文件与 plan.json 中对应条目。`,
          `缺口：\n${gaps}`,
          `任务ID：${ctxState.taskID}。不要改动其他单元。`,
        ].join("\n"));
        try {
          const fresh = await readPlan(ctxState.taskID);
          const next = fresh.units.find((u) => u.id === unit.id);
          if (next) {
            Object.assign(unit, next);
            current = unit;
          }
          if (!(await fs.access(current._file).then(() => true, () => false))) {
            throw new Error(`re-plan did not write unit spec: ${current._file}`);
          }
        } catch (e) {
          st.status = "failed";
          st.error = `re-plan failed: ${e?.message || e}`;
          await report(`${unit.id} 重新规划失败，已保留 worktree: ${wt.directory}`);
          return;
        }
        summary = await ask(executor, await executorPrompt(current, ctxState.taskText, current._file, round, gaps));
      } else {
        summary = await ask(executor, `verifier 判定未通过，请继续修复。缺口：\n${gaps}\n\n${HOT_ZONE_RULE}`);
      }

      // Debug boundary check: executor must only touch declared files.
      let boundaryViolations = [];
      let verifierBefore = "";
      let verifierModified = false;
      if (ctxState.dbg.enabled) {
        const changed = await L.gitChangedFiles(wt.directory);
        const declaredNow = declaredFiles(current, wt.directory);
        const allowed = new Set(declaredNow);
        boundaryViolations = changed.filter((f) => !allowed.has(f) && !isArtifactPath(f));
        await dlog(ctxState.dbg, "unit.boundary", {
          unit: unit.id, round, phase: "executor",
          ok: boundaryViolations.length === 0, changed, declared: declaredNow, violations: boundaryViolations,
        });
        verifierBefore = await L.gitStatusPorcelain(wt.directory);
      }

      const verdictText = await ask(verifier, await verifierPrompt(current, summary, round));
      if (ctxState.dbg.enabled) {
        const afterV = await L.gitStatusPorcelain(wt.directory);
        // Compare source files only: running tests may create lockfiles or
        // build output, which are not verifier edits to the unit.
        const beforeFiles = L.parseChangedFiles(verifierBefore).filter((f) => !isArtifactPath(f));
        const afterFiles = L.parseChangedFiles(afterV).filter((f) => !isArtifactPath(f));
        verifierModified = JSON.stringify(beforeFiles) !== JSON.stringify(afterFiles);
        await dlog(ctxState.dbg, "verifier.boundary", {
          unit: unit.id, round, ok: !verifierModified,
          before: beforeFiles, after: afterFiles,
          ...(verifierModified ? { beforeRaw: verifierBefore, afterRaw: afterV } : {}),
        });
      }
      let v = L.parseVerdict(verdictText);
      let verdictOverride = false;
      if (ctxState.dbg.enabled && (boundaryViolations.length || verifierModified)) {
        const details = [
          ...boundaryViolations.map((f) => `越界文件（不在单元声明内）: ${f}`),
          ...(verifierModified ? ["verifier 在验收期间修改了工作区文件"] : []),
        ].join("\n");
        v = { verdict: "INCOMPLETE", gapType: "IMPL_GAP", raw: `DEBUG 边界违规:\n${details}\n\n${v.raw}` };
        verdictOverride = true;
      }
      await dlog(ctxState.dbg, "unit.verdict", {
        unit: unit.id, round, verdict: v.verdict, gapType: v.gapType, override: verdictOverride,
      });
      if (v.verdict === "DONE") {
        try {
          const declared = declaredFiles(unit, wt.directory);
          let debugRanges = null;
          if (ctxState.dbg.enabled) {
            await L.gitStagePaths(wt.directory, declared);
            const all = await L.gitDiffRanges(wt.directory);
            debugRanges = {};
            for (const f of declared) if (all[f]) debugRanges[f] = all[f];
          }
          await L.gitCommit(wt.directory, `auto(${ctxState.taskID}): ${unit.id} ${unit.type || "impl"}`, true, declared);
          const wtHead = await L.gitHead(wt.directory);
          if (ctxState.dbg.enabled) {
            await dlog(ctxState.dbg, "unit.lines", { unit: unit.id, commit: wtHead, ranges: debugRanges || {} });
          }
          if (ctxState.abort.reason) {
            st.status = "failed";
            st.error = `skipped merge: ${ctxState.abort.reason}`;
            await report(`${unit.id} 已通过验收，但因其他单元冲突停止，未合并（worktree: ${wt.directory}）`);
            return;
          }
          if (!(await L.gitIsClean(rootDir))) {
            st.status = "failed";
            st.error = `repo not clean before merge; refusing to merge`;
            ctxState.abort.reason = `dirty root before merging ${unit.id}`;
            await report(`${unit.id} 验收通过但主仓库不干净，已停止并保留 worktree: ${wt.directory}`);
            return;
          }
          const merged = await L.gitMergeSquash(rootDir, wtHead);
          if (!merged.ok) {
            st.status = "failed";
            st.error = `merge conflict: ${merged.conflicts.join(", ") || merged.output}`;
            ctxState.abort.reason = `merge conflict on ${unit.id}`;
            await dlog(ctxState.dbg, "unit.mergeConflict", { unit: unit.id, conflicts: merged.conflicts });
            await L.gitResetHard(rootDir);
            await report(`${unit.id} 合并冲突，已停止并保留 worktree: ${wt.directory}\n冲突文件: ${st.error}`);
            return;
          }
          if (opts.integrationCommand) {
            try {
              await L.shell(opts.integrationCommand, rootDir);
            } catch (e) {
              await L.gitResetHard(rootDir);
              st.status = "failed";
              st.error = `integration check failed: ${e?.message || e}`;
              await report(`${unit.id} 集成检查失败，已回滚该单元合并并保留 worktree: ${wt.directory}\n${st.error}`);
              return;
            }
          }
          await L.gitCommitStaged(rootDir, `auto(${ctxState.taskID}): merge ${unit.id}`);
          st.status = "done";
          st.commit = await L.gitHead(rootDir).catch(() => "");
          await dlog(ctxState.dbg, "unit.merged", { unit: unit.id, mergeCommit: st.commit, unitCommit: wtHead });
          await removeWorktree(wt).catch(() => {});
          await dlog(ctxState.dbg, "unit.done", { unit: unit.id, rounds: round, commit: st.commit });
          await report(`${unit.id} 完成并合并 (第 ${round} 轮验收)`);
          return;
        } catch (e) {
          st.status = "failed";
          st.error = e?.message || String(e);
          await report(`${unit.id} 合并/提交失败，已保留 worktree: ${wt.directory}\n${st.error}`);
          return;
        }
      }

      if (v.verdict !== "INCOMPLETE") {
        st.status = "failed";
        st.error = `verifier returned no verdict: ${v.raw.slice(0, 200)}`;
        await dlog(ctxState.dbg, "unit.failed", { unit: unit.id, reason: "no-verdict", raw: v.raw.slice(0, 300) });
        await report(`${unit.id} 验收结果无法解析，已保留 worktree: ${wt.directory}`);
        return;
      }

      gapType = v.gapType || "IMPL_GAP";
      gaps = v.raw;
      await report(`${unit.id} 第 ${round} 轮未通过 (${gapType})，打回继续`);
    }

    st.status = "failed";
    st.error = `not done after ${opts.maxVerifyRounds} rounds; last gaps:\n${gaps}`;
    await dlog(ctxState.dbg, "unit.failed", { unit: unit.id, reason: "rounds-exhausted", gaps: String(gaps).slice(0, 500) });
    await report(`${unit.id} ${opts.maxVerifyRounds} 轮后仍未完成，已保留 worktree: ${wt.directory}\n${gaps}`);
  }

  // A fresh repo needs an initial commit before any worktree can be created.
  // Ask through the root session (switched to plan) question tool; the plugin
  // ctx has no form API in this runtime. Throws with guidance on no/timeout.
  async function askEmptyCommit(dbg) {
    const waitMs = opts.askTimeoutMs ?? 5 * 60 * 1000;
    await dlog(dbg, "emptyCommit.ask");
    await ctx.session.update({ sessionID: rootSessionID, title: titleWith("⏳", "等待确认是否创建空 commit") }).catch(() => {});
    await report("等待用户确认是否创建空 commit");
    let text = "";
    try {
      text = await askPlanner(
        [
          "你是确认助手，只做这一件事，不要修改任何文件，不要执行任何 git 或 shell 命令。",
          "必须使用 question 工具向用户提问，问题只有一个：「已 git init。自动流程需要一个初始提交作为 worktree 基线，是否创建空 commit 并继续？」",
          "选项：创建空 commit（推荐）；不创建，停止任务。",
          "在得到用户回答之前不要输出最终结论。",
          "得到回答后，只回复一行：EMPTY_COMMIT: yes（同意）或 EMPTY_COMMIT: no（不同意）。",
        ].join("\n"),
        waitMs,
      );
    } catch (e) {
      await dlog(dbg, "emptyCommit.timeout", { error: String(e?.message || e) });
      throw new Error(
        `等待用户确认创建空 commit 超时（${Math.round(waitMs / 1000)}s）或确认失败：${e?.message || e}。` +
          `需要继续时请手动创建：git commit --allow-empty -m init 后重新运行 /auto。`,
      );
    }
    const m = String(text || "").match(/EMPTY_COMMIT:\s*(yes|no)\b/i);
    if (!m) {
      throw new Error(
        `无法确认用户是否同意创建空 commit（规划回复：${String(text || "").slice(0, 200)}）。` +
          `需要继续时请手动创建：git commit --allow-empty -m init 后重新运行 /auto。`,
      );
    }
    if (m[1].toLowerCase() === "yes") {
      await dlog(dbg, "emptyCommit.answered", { answer: true });
      return true;
    }
    await dlog(dbg, "emptyCommit.answered", { answer: false });
    throw new Error(
      "用户选择不创建空 commit，已停止。需要继续时请手动创建：git commit --allow-empty -m init 后重新运行 /auto。",
    );
  }

  async function run(sessionID, taskText, { debug = false } = {}) {
    rootSessionID = sessionID;
    rootBaseTitle = "";
    try {
      const info = L.unwrap(await ctx.session.get({ sessionID }));
      if (typeof info?.title === "string") rootBaseTitle = info.title;
    } catch {}
    // Pick up picker changes made since the plugin loaded.
    if (typeof opts.resolveModels === "function") {
      try {
        opts.models = await opts.resolveModels();
      } catch {}
    }
    const id = L.taskID(taskText);
    const dbg = { enabled: debug === true, path: null };
    // Only ever turn the text trace on; OPENCODE_AUTO_DEBUG=1 stays effective
    // for normal runs and is not switched off by them.
    if (dbg.enabled) L.setDebug(true);
    // Debug log lives outside the repo during the run so its creation cannot
    // dirty the clean-tree checks; it is copied into .agents/.plans/ and
    // force-committed at the end (see below).
    if (dbg.enabled) {
      dbg.path = path.join(os.tmpdir(), "opencode-auto-debug", path.basename(rootDir) || "project", `${id}.debug.jsonl`);
    }
    await dlog(dbg, "task.start", {
      task: id, goal: String(taskText).slice(0, 200), rootDir,
      maxConcurrent: opts.maxConcurrent, maxVerifyRounds: opts.maxVerifyRounds,
    });
    await report(`开始任务 ${id}`);

    if (!(await L.gitIsRepo(rootDir))) {
      if (opts.requireGit === false) {
        throw new Error(`当前目录不是 git 仓库：${rootDir}\n请先 git init 并创建初始提交后再运行 /auto（requireGit=false）。`);
      }
      await report(`当前目录不是 git 仓库，已自动执行 git init：${rootDir}`);
      await L.gitInit(rootDir);
      await dlog(dbg, "repo.gitInit", { dir: rootDir });
    }
    if (!(await L.gitHasHead(rootDir))) {
      await askEmptyCommit(dbg);
      await L.gitCommitEmpty(rootDir, "auto: initial commit");
      await report("已创建空 commit 作为初始基线");
    }
    if (!(await L.gitIsClean(rootDir))) {
      throw new Error(`工作区不干净：${rootDir}\n请先提交或暂存现有改动，避免合并时误伤。`);
    }

    const planDir = path.join(rootDir, ".agents", ".plans");
    await fs.mkdir(planDir, { recursive: true });
    await dlog(dbg, "plan.start", { task: id, mode: "main-plan" });
    await askPlanner(await planPrompt(taskText, id, planDir));
    if (dbg.enabled) {
      const changed = await L.gitChangedFiles(rootDir);
      const violations = changed.filter((f) => !f.startsWith(".agents/.plans/"));
      await dlog(dbg, "plan.boundary", { ok: violations.length === 0, changed, violations });
    }
    await writePlansGitignore();
    await report(`规划完成，写入 .agents/.plans/${id}.md 与 ${id}.json`);
    try {
      await L.gitCommitPaths(rootDir, `auto(${id}): plan`, [".agents/.plans"]);
    } catch {}
    await dlog(dbg, "plan.committed", { commit: await L.gitHead(rootDir).catch(() => "") });

    let plan = await readPlan(id);
    await dlog(dbg, "plan.done", { units: plan.units.map((u) => ({ id: u.id, type: u.type || "impl", files: u.files || [], deps: u.deps || [], api: u.api || [] })) });
    let missing = await missingUnitFiles(plan);
    if (missing.length) {
      await askPlanner([
        `计划缺少以下单元的规格文件：${missing.join(", ")}。`,
        `请只为这些单元补写 \`${planDir}/${id}-<单元ID>.md\`（目标、范围、契约、验收标准、依赖），并保持 plan.json 一致；不要改动其他内容。`,
        `任务ID：${id}。`,
      ].join("\n"));
      plan = await readPlan(id);
      missing = await missingUnitFiles(plan);
      if (missing.length) {
        throw new Error(`计划缺少单元规格文件：${missing.join(", ")}\n预期路径：${planDir}/${id}-<单元ID>.md`);
      }
    }
    let missingApi = unitsMissingApi(plan);
    if (missingApi.length) {
      await askPlanner([
        `以下桩单元没有在 plan.json 的 api 字段给出公开接口清单：${missingApi.join(", ")}。`,
        `请只为这些单元补充精确的公开标识符与签名（name/signature/note），并同步到对应单元规格文件；不要写函数体，不要改动其他内容。`,
        `任务ID：${id}。`,
      ].join("\n"));
      plan = await readPlan(id);
      missingApi = unitsMissingApi(plan);
      if (missingApi.length) {
        throw new Error(`桩单元缺少 api 公开接口清单：${missingApi.join(", ")}`);
      }
    }
    const st = new Map();
    const ctxState = { taskID: id, taskText, abort: { reason: "" }, planDir, dbg, get: (k) => st.get(k) };
    for (const u of plan.units) st.set(u.id, { unit: u, status: "todo", rounds: 0 });

    const done = () => [...st.values()].filter((s) => s.status === "done").length;
    const failed = () => [...st.values()].filter((s) => s.status === "failed").length;

    while (done() + failed() < plan.units.length) {
      if (ctxState.abort.reason) break;
      const ready = plan.units.filter(
        (u) => st.get(u.id).status === "todo" && (u.deps || []).every((d) => st.get(d)?.status === "done"),
      );
      if (!ready.length) break;
      const batch = ready.slice(0, opts.maxConcurrent);
      await Promise.all(batch.map((u) => runUnit(u, ctxState)));
    }

    const leftovers = [...st.entries()].filter(([, s]) => s.status === "todo");
    for (const [uid, s] of leftovers) {
      s.status = "failed";
      s.error = ctxState.abort.reason ? `aborted: ${ctxState.abort.reason}` : "dependencies not satisfied";
    }

    const lines = [...st.entries()].map(([uid, s]) => `${uid}: ${s.status}${s.error ? ` (${s.error})` : ""}`);
    await dlog(dbg, "task.end", { task: id, done: done(), total: plan.units.length, failed: failed(), lines });
    await report(`任务 ${id} 结束\n${lines.join("\n")}`);
    // Final title must be written after the last report(), which mirrors
    // progress onto the title as `auto ⏳ ...`.
    const mark = failed() || ctxState.abort.reason ? "❌" : "✅";
    await ctx.session
      .update({ sessionID, title: titleWith(mark, `${done()}/${plan.units.length}`) })
      .catch(() => {});
    if (dbg.enabled) {
      // Persist the debug log into git history (plans dir is gitignored, so force-add).
      try {
        const dest = path.join(rootDir, ".agents", ".plans", `${id}.debug.jsonl`);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.copyFile(dbg.path, dest);
        await L.gitCommitPaths(rootDir, `auto(${id}): debug log`, [`.agents/.plans/${id}.debug.jsonl`], true);
      } catch {}
    }
    return lines.join("\n");
  }

  // Early failures never reach run()'s final title; let the command callback
  // mark the preserved-title form instead of a bare "auto ❌".
  run.setFailureTitle = async (sessionID) => {
    await ctx.session.update({ sessionID, title: titleWith("❌", "") }).catch(() => {});
  };

  return run;
}
