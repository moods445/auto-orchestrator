import { execFile, exec } from "node:child_process";
import { promisify } from "node:util";
import fsSync from "node:fs";
import path from "node:path";

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);

export async function run(cmd, args = [], cwd) {
  const { stdout } = await execFileAsync(cmd, args, { cwd, maxBuffer: 8 * 1024 * 1024 });
  return stdout.trim();
}

// Same as run() but keeps stdout verbatim. Git porcelain output encodes the
// index/worktree status in the first two columns, and trimming drops the
// leading space of an unstaged change (" M path").
export async function runRaw(cmd, args = [], cwd) {
  const { stdout } = await execFileAsync(cmd, args, { cwd, maxBuffer: 8 * 1024 * 1024 });
  return stdout;
}

export async function shell(command, cwd) {
  const { stdout } = await execAsync(command, { cwd, maxBuffer: 8 * 1024 * 1024 });
  return stdout.trim();
}

export function parseModel(ref) {
  if (!ref || typeof ref !== "string") return undefined;
  const i = ref.indexOf("/");
  if (i <= 0) return undefined;
  return { providerID: ref.slice(0, i), id: ref.slice(i + 1) };
}

export function slugify(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "task";
}

export function taskID(text) {
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}${String(d.getSeconds()).padStart(2, "0")}`;
  return `auto-${stamp}-${slugify(text)}`;
}

export async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function lastAssistantText(messages, after) {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const raw = messages[i];
    const m = raw?.data && typeof raw.data === "object" ? raw.data : raw;
    if (!m) continue;
    const created = m?.time?.created;
    if (typeof after === "number" && typeof created === "number" && created <= after) break;
    if (m.type !== "assistant" || !Array.isArray(m.content)) continue;
    const parts = m.content
      .filter((p) => p?.type === "text" && typeof p.text === "string")
      .map((p) => p.text);
    if (parts.length && parts.join("\n").trim()) return parts.join("\n");
  }
  return "";
}

export function validatePlan(plan) {
  if (!plan || typeof plan !== "object") throw new Error("plan.json is not an object");
  if (!Array.isArray(plan.units) || plan.units.length === 0) throw new Error("plan.json has no units");
  const ids = new Set();
  for (const u of plan.units) {
    if (!u.id || typeof u.id !== "string") throw new Error("unit missing id");
    if (ids.has(u.id)) throw new Error(`duplicate unit id: ${u.id}`);
    ids.add(u.id);
  }
  // Normalize deps to bare unit IDs: planners sometimes write
  // "U1：需要已冻结的姓氏池落点" instead of "U1".
  for (const u of plan.units) {
    const raw = Array.isArray(u.deps) ? u.deps : [];
    const norm = raw.map((d) => {
      const s = String(d).trim();
      const m = s.match(/^([A-Za-z][A-Za-z0-9_-]*)/);
      const tok = m ? m[1] : s;
      return ids.has(tok) ? tok : s;
    });
    u.deps = norm.filter((v, i) => norm.indexOf(v) === i);
  }
  for (const u of plan.units) {
    for (const d of u.deps || []) {
      if (!ids.has(d)) throw new Error(`unit ${u.id} depends on unknown unit ${d}`);
      if (d === u.id) throw new Error(`unit ${u.id} depends on itself`);
    }
  }
  // Public API entries are the cross-unit contract. Accept both
  // "name(args) -> ret" strings and { name, signature, note } objects.
  for (const u of plan.units) {
    const raw = Array.isArray(u.api) ? u.api : [];
    u.api = raw
      .map((entry) => {
        if (typeof entry === "string") {
          const s = entry.trim();
          return s ? { name: s, signature: "", note: "" } : null;
        }
        if (!entry || typeof entry !== "object") return null;
        const name = typeof entry.name === "string" ? entry.name.trim() : "";
        if (!name) return null;
        return {
          name,
          signature: typeof entry.signature === "string" ? entry.signature.trim() : "",
          note: typeof entry.note === "string" ? entry.note.trim() : "",
        };
      })
      .filter(Boolean);
  }
  // cycle check
  const state = new Map();
  const visit = (id) => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) throw new Error(`dependency cycle at ${id}`);
    state.set(id, 1);
    const u = plan.units.find((x) => x.id === id);
    for (const d of u?.deps || []) visit(d);
    state.set(id, 2);
  };
  for (const u of plan.units) visit(u.id);
  return plan;
}

export function parseVerdict(text) {
  const vm = String(text || "").match(/^\s*VERDICT:\s*(DONE|INCOMPLETE)\s*$/m);
  const gm = String(text || "").match(/^\s*GAP_TYPE:\s*(PLAN_GAP|IMPL_GAP)\s*$/m);
  if (!vm) return { verdict: "UNKNOWN", gapType: gm?.[1] || null, raw: String(text || "") };
  return {
    verdict: vm[1],
    gapType: vm[1] === "INCOMPLETE" ? gm?.[1] || "IMPL_GAP" : null,
    raw: String(text || ""),
  };
}

export async function gitHead(dir) {
  return run("git", ["rev-parse", "HEAD"], dir);
}

export async function gitIsRepo(dir) {
  try {
    return (await run("git", ["rev-parse", "--is-inside-work-tree"], dir)) === "true";
  } catch {
    return false;
  }
}

export async function gitIsClean(dir) {
  try {
    return (await run("git", ["status", "--porcelain"], dir)) === "";
  } catch {
    return false;
  }
}

export async function gitInit(dir) {
  return run("git", ["init", "-q"], dir);
}

export async function gitHasHead(dir) {
  try {
    await run("git", ["rev-parse", "--verify", "-q", "HEAD"], dir);
    return true;
  } catch {
    return false;
  }
}

const IDENT = [
  "-c", "user.name=OpenCode Auto",
  "-c", "user.email=auto@opencode.local",
];

export async function gitCommit(dir, message, allowEmpty = true, paths = null) {
  if (Array.isArray(paths) && paths.length) {
    // Stage only the unit's declared files so stray artifacts (e.g. __pycache__)
    // never reach the merge. Paths that do not exist are ignored.
    for (const p of paths) {
      try {
        await run("git", ["add", "-A", "--", p], dir);
      } catch {}
    }
  } else {
    await run("git", ["add", "-A"], dir);
  }
  const args = [...IDENT, "commit", "-m", message];
  if (allowEmpty) args.push("--allow-empty");
  return run("git", args, dir);
}

export async function gitCommitEmpty(dir, message) {
  return run("git", [...IDENT, "commit", "--allow-empty", "-qm", message], dir);
}

export async function gitStagePaths(dir, paths) {
  for (const p of paths || []) {
    try {
      await run("git", ["add", "-A", "--", p], dir);
    } catch {}
  }
}

export async function gitCommitStaged(dir, message) {
  try {
    return await run("git", [...IDENT, "commit", "-m", message], dir);
  } catch (e) {
    // The squash merge can be empty when the unit's result is already on the
    // branch (e.g. a stub that already satisfies the impl). Not a failure.
    // Use a locale-independent staged check.
    try {
      await run("git", ["diff", "--cached", "--quiet"], dir);
      return "";
    } catch {}
    throw e;
  }
}

export async function gitCommitPaths(dir, message, paths, force = false) {
  await run("git", ["add", ...(force ? ["--force"] : []), "--", ...paths], dir);
  const args = [...IDENT, "commit", "-m", message];
  try {
    return await run("git", args, dir);
  } catch (e) {
    // Nothing staged (e.g. plans dir already committed): don't fail the run.
    try {
      await run("git", ["diff", "--cached", "--quiet"], dir);
      return "";
    } catch {}
    throw e;
  }
}

export async function gitMergeSquash(root, ref) {
  try {
    // A successful squash merge stages the branch diff (status is non-empty),
    // so success is decided by the exit code, not by status.
    const out = await run("git", [...IDENT, "merge", "--squash", ref], root);
    return { ok: true, conflicts: [], output: out };
  } catch (e) {
    let conflicts = [];
    try {
      conflicts = (await run("git", ["diff", "--name-only", "--diff-filter=U"], root))
        .split("\n").filter(Boolean);
    } catch {}
    return { ok: false, conflicts, output: String(e?.stdout || e?.message || e) };
  }
}

export async function gitResetHard(dir) {
  return run("git", ["reset", "--hard", "HEAD"], dir);
}

// Plain git worktree fallback for when ctx.worktree cannot create one (for
// example right after git init in this same run, before location reloaded).
export async function gitWorktreeAdd(repoDir, wtDir) {
  fsSync.mkdirSync(path.dirname(wtDir), { recursive: true });
  await run("git", ["worktree", "add", "--detach", wtDir, "HEAD"], repoDir);
  return wtDir;
}

export async function gitWorktreeRemove(repoDir, wtDir) {
  try {
    await run("git", ["worktree", "remove", "--force", wtDir], repoDir);
  } catch {}
  try {
    await run("git", ["worktree", "prune"], repoDir);
  } catch {}
}

// --- debug-mode helpers -------------------------------------------------

export async function gitStatusPorcelain(dir) {
  try {
    return await runRaw("git", ["status", "--porcelain", "--untracked-files=all"], dir);
  } catch {
    return "";
  }
}

export function parseChangedFiles(porcelain) {
  const files = new Set();
  for (let line of String(porcelain || "").split("\n")) {
    if (!line.trim()) continue;
    // Defensive: if a caller trimmed the first line, git's unstaged marker
    // (" M path") lost its leading space; restore the two-column status.
    if (/^[MADRCU?!] /.test(line) && !/^[ MADRCU?!][MADRCU?!] /.test(line)) line = ` ${line}`;
    let p = line.slice(3).trim();
    if (p.includes(" -> ")) p = p.split(" -> ").pop().trim();
    p = p.replace(/^"|"$/g, "");
    if (p) files.add(p);
  }
  return [...files].sort();
}

export async function gitChangedFiles(dir) {
  return parseChangedFiles(await gitStatusPorcelain(dir));
}

// Added-line ranges per file for staged changes vs HEAD: {file: [[start,end],...]}
// Caller stages first (gitStagePaths) so brand-new files are included.
export async function gitDiffRanges(dir) {
  let out = "";
  try {
    out = await run("git", ["diff", "--cached", "--unified=0", "--no-color", "HEAD", "--"], dir);
  } catch {
    return {};
  }
  const ranges = {};
  let file = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const parts = line.split(" ");
      const b = parts[parts.length - 1] || "";
      file = b.startsWith("b/") ? b.slice(2) : b;
      if (file && !ranges[file]) ranges[file] = [];
    } else if (file && line.startsWith("@@")) {
      const m = line.match(/\+(\d+)(?:,(\d+))?/);
      if (!m) continue;
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      if (count > 0) ranges[file].push([start, start + count - 1]);
    }
  }
  return ranges;
}

export function unwrap(result) {
  if (result && typeof result === "object" && "data" in result) return result.data;
  return result;
}

let debugEnabled = typeof process !== "undefined" && process.env?.OPENCODE_AUTO_DEBUG === "1";

export function setDebug(enabled) {
  if (typeof enabled === "boolean") debugEnabled = enabled;
}

export function trace(text) {
  if (!debugEnabled) return;
  try {
    fsSync.appendFileSync("/tmp/auto-orch.log", `${new Date().toISOString()} ${text}\n`);
  } catch {}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pendingForms(ctx, sessionID) {
  const api = ctx.session?.form;
  if (!api || typeof api.list !== "function") return [];
  try {
    return unwrap(await api.list({ sessionID })) || [];
  } catch {
    return [];
  }
}

export async function waitForIdle(ctx, sessionID, timeoutMs, after) {
  const deadline = Date.now() + timeoutMs;
  let last;
  let n = 0;
  while (Date.now() < deadline) {
    const got = await ctx.session.get({ sessionID }).catch((e) => ({ __error: String(e) }));
    const info = unwrap(got);
    if (n++ === 0 || n % 10 === 0) trace(`wait ${sessionID} poll${n} ${JSON.stringify({outcome:info?.outcome,time:info?.time,after})}`);
    last = info;
    const t = info?.time;
    // A freshly created session already has busy/idle markers. Only an idle
    // newer than the prompt's user message means this turn actually finished.
    if (
      info?.outcome &&
      typeof t?.idle === "number" &&
      (typeof after !== "number" || t.idle > after)
    ) break;
    const forms = await pendingForms(ctx, sessionID);
    if (forms.length) {
      const q = forms.map((f) => `${f.id}: ${JSON.stringify(f.fields || f)}`).join("\n");
      throw new Error(`NEEDS_USER_INPUT:\n${q}`);
    }
    await sleep(1500);
  }
  if (!last?.outcome || (typeof after === "number" && !(last?.time?.idle > after))) {
    throw new Error(`session ${sessionID} did not finish in time`);
  }
  return last;
}
