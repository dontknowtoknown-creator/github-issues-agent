#!/usr/bin/env node
/**
 * server.mjs - Zero-dependency local web dashboard for github_issues_agent.
 * Strictly binds to 127.0.0.1 with Host/Origin checks and per-session CSRF token.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const SCRIPT_PATH = path.join(ROOT_DIR, "scripts", "oss_agent.mjs");
const CONFIG_PATH = path.join(ROOT_DIR, "config.json");
const LEDGER_PATH = path.join(ROOT_DIR, "ledger.json");
const CHECKPOINT_PATH = path.join(ROOT_DIR, "checkpoint.json");
const MEMORY_PATH = path.join(ROOT_DIR, "memory.json");
const RUNS_DIR = path.join(ROOT_DIR, "runs");
const WORKTREES_DIR = path.join(ROOT_DIR, "worktrees");
const INDEX_HTML_PATH = path.join(__dirname, "index.html");
const PLUGIN_GH_CMD = path.join(
  os.homedir(),
  ".gemini",
  "config",
  "plugins",
  "github",
  "skills",
  "github",
  "scripts",
  process.platform === "win32" ? "gh.cmd" : "gh"
);
const GH_CMD =
  process.env.GH_CMD || (fs.existsSync(PLUGIN_GH_CMD) ? PLUGIN_GH_CMD : "gh");

const HOST = "127.0.0.1";
const PORT = Math.max(1024, Math.min(65535, parseInt(process.env.PORT || "4747", 10) || 4747));
const CSRF_TOKEN = crypto.randomBytes(24).toString("hex");

const buildIssueSolvePrompt = (cfg, issueObj) => {
  const acct = cfg?.githubAccount ? String(cfg.githubAccount).trim() : "";
  const acctLine = acct
    ? `Always set $env:AGY_ACCOUNT = "${acct}" before every ${GH_CMD} call.`
    : `Invoke ${GH_CMD} directly for GitHub reads/writes.`;
  const issueKey = issueObj?.issue || "the next queued issue";
  const issueUrl = issueObj?.url || issueObj?.issueUrl || "";
  return [
    `Solve ${issueKey}${issueUrl ? " (" + issueUrl + ")" : ""} using ${ROOT_DIR}\\SKILL.md and ${ROOT_DIR}\\references\\confidence-rubric.md.`,
    `First run node "${SCRIPT_PATH}" checkpoint-show and continue directly from ${issueKey} (do NOT skip to a different issue).`,
    acctLine,
    `Never mix gh.cmd and git on the same shell line, check scan-policy + timeline (open/merged PRs) + memory-show first, clone shallowly into worktrees/, run tests inside the sandbox with a failing-before/passing-after reproduction test, run audit-diff (including EOL check), and open a Draft PR ONLY (--draft, Refs #<num>, transparent AI disclosure, preserve upstream LF line endings) if Stage 1 >= 80, Stage 2 >= 90, budget allows, and check-git-identity is valid. Finally record ledger + learn + auto-tune + cleanup + write report under ${RUNS_DIR}\\.`,
  ].join(" ");
};

const RUN_PROMPT_BASE = (cfg) => {
  const acct = cfg?.githubAccount ? String(cfg.githubAccount).trim() : "";
  const acctLine = acct
    ? `Always set $env:AGY_ACCOUNT = "${acct}" before every ${GH_CMD} call.`
    : `Invoke ${GH_CMD} directly for GitHub reads/writes.`;
  return [
    `Read and follow ${ROOT_DIR}\\SKILL.md and ${ROOT_DIR}\\references\\confidence-rubric.md.`,
    `Always run Step 0 (node "${SCRIPT_PATH}" checkpoint-show) first and resume exactly where the previous run left off.`,
    acctLine,
    `Never mix gh.cmd and git on the same shell line, keep tests sandboxed, load memory-show before investigating, respect repository AI/assignment policies, enforce Stage 1 >= 80 and Stage 2 >= 90 with failing-before/passing-after repro tests and clean audit-diff, open Draft PRs only (--draft, Refs #<num>, transparent AI disclosure) within budget and when check-git-identity is valid, call learn + auto-tune (and propose-upgrade when spotting repeatable gaps) at end of run, persist checkpoint updates at every phase, and save the dated report under ${RUNS_DIR}\\.`,
  ].join(" ");
};

const jobState = {
  running: false,
  action: null,
  startedAt: null,
  finishedAt: null,
  exitCode: null,
  logs: [],
  child: null,
};

function pushLog(line, level = "info") {
  const ts = new Date().toLocaleTimeString("en-GB", { hour12: false });
  const text = String(line || "");
  for (const part of text.split(/\r?\n/)) {
    if (!part) continue;
    jobState.logs.push({ ts, level, text: part.slice(0, 1000) });
  }
  if (jobState.logs.length > 400) {
    jobState.logs.splice(0, jobState.logs.length - 400);
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function runAgentCli(cliArgs) {
  const res = spawnSync(process.execPath, [SCRIPT_PATH, ...cliArgs], {
    cwd: ROOT_DIR,
    encoding: "utf8",
    windowsHide: true,
    timeout: 20000,
    env: { ...process.env, OSS_AGENT_STATE_DIR: ROOT_DIR },
  });
  const out = (res.stdout || "").trim();
  const err = (res.stderr || "").trim();
  if (res.status !== 0) {
    throw new Error(err || out || `oss_agent exited with code ${res.status}`);
  }
  return out ? JSON.parse(out) : {};
}

function listRuns() {
  if (!fs.existsSync(RUNS_DIR)) return [];
  return fs
    .readdirSync(RUNS_DIR)
    .filter((f) => /^[A-Za-z0-9._-]+\.md$/.test(f))
    .map((name) => {
      const stat = fs.statSync(path.join(RUNS_DIR, name));
      return {
        name,
        sizeBytes: stat.size,
        modifiedAt: stat.mtime.toISOString(),
      };
    })
    .sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt));
}

function countWorktrees() {
  if (!fs.existsSync(WORKTREES_DIR)) return 0;
  return fs.readdirSync(WORKTREES_DIR).length;
}

function issueLinks(issueKey) {
  const m = String(issueKey || "").match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/);
  if (!m) return { ownerRepo: null, number: null, repoUrl: null, issueUrl: null };
  return {
    ownerRepo: m[1],
    number: parseInt(m[2], 10),
    repoUrl: `https://github.com/${m[1]}`,
    issueUrl: `https://github.com/${m[1]}/issues/${m[2]}`,
  };
}

function buildPipeline(checkpoint, ledger, job) {
  const running = [];
  if (checkpoint?.active && checkpoint?.currentIssue?.issue) {
    const ci = checkpoint.currentIssue;
    const links = issueLinks(ci.issue);
    running.push({
      issue: ci.issue,
      ownerRepo: ci.ownerRepo || links.ownerRepo,
      number: ci.number || links.number,
      title: ci.title || ci.notes || "In progress",
      repoUrl: links.repoUrl,
      issueUrl: ci.url || links.issueUrl,
      phase: checkpoint.phase || "investigating",
      branch: ci.branch || null,
      worktree: ci.worktree || null,
      stage1Score: ci.stage1Score ?? null,
      stage2Score: ci.stage2Score ?? null,
      reproConfirmedFailed: Boolean(ci.reproConfirmedFailed),
      prUrl: ci.prUrl || null,
      updatedAt: ci.updatedAt || checkpoint.updatedAt || null,
      jobRunning: Boolean(job?.running),
    });
  }
  const upcoming = (Array.isArray(checkpoint?.shortlist) ? checkpoint.shortlist : []).map(
    (item, idx) => {
      const key = item.issue || `${item.ownerRepo}#${item.number}`;
      const links = issueLinks(key);
      return {
        rank: idx + 1,
        issue: key,
        ownerRepo: item.ownerRepo || links.ownerRepo,
        number: item.number || links.number,
        title: item.title || "(untitled)",
        repoUrl: links.repoUrl,
        issueUrl: item.url || links.issueUrl,
        labels: item.labels || [],
        commentsCount: item.commentsCount ?? 0,
        warnings: item.warnings || [],
      };
    }
  );
  const completed = Object.entries(ledger?.issues || {})
    .map(([issueKey, val]) => {
      const links = issueLinks(issueKey);
      return {
        issue: issueKey,
        ownerRepo: val.ownerRepo || links.ownerRepo,
        number: val.number || links.number,
        title: val.title || null,
        repoUrl: val.repoUrl || links.repoUrl,
        issueUrl: val.issueUrl || links.issueUrl,
        prUrl: val.prUrl || null,
        status: val.status,
        stage: val.stage,
        confidence: val.confidence,
        reason: val.reason,
        attempts: val.attempts || 1,
        updatedAt: val.updatedAt || null,
      };
    })
    .sort((a, b) => {
      // Put opened Draft PRs at top, then newest first
      if ((a.status === "draft_pr_opened") !== (b.status === "draft_pr_opened")) {
        return a.status === "draft_pr_opened" ? -1 : 1;
      }
      return Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0);
    });
  return { running, upcoming, completed };
}

function getFullState() {
  let status = null;
  let statusError = null;
  try {
    status = runAgentCli(["status"]);
  } catch (err) {
    statusError = err.message;
  }
  const cfg = readJsonSafe(CONFIG_PATH, {});
  const checkpoint = readJsonSafe(CHECKPOINT_PATH, {});
  const ledger = readJsonSafe(LEDGER_PATH, { issues: {}, repoCooldowns: {}, prHistory: [] });
  return {
    serverVersion: "2.1",
    rootDir: ROOT_DIR,
    host: `http://${HOST}:${PORT}`,
    status,
    statusError,
    config: cfg,
    checkpoint,
    ledger,
    memory: readJsonSafe(MEMORY_PATH, {
      lessons: [],
      repoProfiles: {},
      bucketStats: {},
      autoBlockedRepos: {},
      tuningHistory: [],
      upgrades: [],
    }),
    pipeline: buildPipeline(checkpoint, ledger, jobState),
    runs: listRuns(),
    worktreeCount: countWorktrees(),
    runPrompt: RUN_PROMPT_BASE(cfg),
    job: {
      running: jobState.running,
      action: jobState.action,
      startedAt: jobState.startedAt,
      finishedAt: jobState.finishedAt,
      exitCode: jobState.exitCode,
      logs: jobState.logs,
    },
  };
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function isAllowedHost(hostHeader) {
  if (!hostHeader) return false;
  const h = hostHeader.toLowerCase();
  return h === `127.0.0.1:${PORT}` || h === `localhost:${PORT}`;
}

function isAllowedOrigin(originHeader) {
  if (!originHeader) return true;
  const o = originHeader.toLowerCase();
  return o === `http://127.0.0.1:${PORT}` || o === `http://localhost:${PORT}`;
}

function readBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const txt = Buffer.concat(chunks).toString("utf8");
      if (!txt) return resolve({});
      try {
        resolve(JSON.parse(txt));
      } catch {
        reject(new Error("Invalid JSON body."));
      }
    });
    req.on("error", reject);
  });
}

function validateAndMergeConfig(existing, incoming) {
  const next = { ...existing };
  const listFields = [
    "languages",
    "preferLanguages",
    "searchLabels",
    "allowlistRepos",
    "denylistRepos",
    "allowedLicenses",
  ];
  for (const field of listFields) {
    if (field in incoming) {
      if (!Array.isArray(incoming[field])) {
        throw new Error(`Field "${field}" must be an array of strings.`);
      }
      next[field] = incoming[field]
        .map((v) => String(v).trim())
        .filter(Boolean);
    }
  }
  const intBounds = {
    minStars: [0, 1000000],
    maxStars: [1, 5000000],
    maxRepoInactiveDays: [1, 3650],
    maxIssueComments: [0, 200],
    maxIssueAgeDays: [1, 3650],
    maxIssuesPerRepoPerRun: [1, 10],
    stage1MinConfidence: [1, 100],
    stage2MinConfidence: [1, 100],
    maxDeepEvaluationsPerRun: [1, 30],
    maxDraftPrsPerRun: [1, 9999],
    maxDraftPrsPerDay: [0, 9999],
    maxDraftPrsPer7Days: [0, 9999],
    repoCooldownDays: [0, 365],
    retryBlockedIssueDays: [0, 365],
    maxFilesChanged: [1, 50],
    maxDiffLines: [10, 2000],
  };
  for (const [field, [min, max]] of Object.entries(intBounds)) {
    if (field in incoming) {
      const n = Number(incoming[field]);
      if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
        throw new Error(`Field "${field}" must be an integer between ${min} and ${max}.`);
      }
      next[field] = n;
    }
  }
  if (next.minStars > next.maxStars) {
    throw new Error("minStars cannot be greater than maxStars.");
  }
  if ("includeAnyInstalledLanguage" in incoming) {
    next.includeAnyInstalledLanguage = Boolean(incoming.includeAnyInstalledLanguage);
  }
  if ("paused" in incoming) {
    next.paused = Boolean(incoming.paused);
  }
  if ("unlimitedBudget" in incoming) {
    next.unlimitedBudget = Boolean(incoming.unlimitedBudget);
  }
  if ("gitAuthorName" in incoming) {
    next.gitAuthorName = String(incoming.gitAuthorName || "").trim();
  }
  if ("githubAccount" in incoming) {
    next.githubAccount = String(incoming.githubAccount || "").trim();
  }
  if ("gitAuthorEmail" in incoming) {
    const email = String(incoming.gitAuthorEmail || "").trim();
    if (email && !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(email)) {
      throw new Error(`Invalid gitAuthorEmail: "${email}"`);
    }
    next.gitAuthorEmail = email;
  }
  if ("disclosureFooter" in incoming) {
    next.disclosureFooter = String(incoming.disclosureFooter || "").trim();
  }
  next.stateDir = ROOT_DIR;
  return next;
}

function quoteCmdArg(arg) {
  const s = String(arg);
  if (/[\r\n]/.test(s)) throw new Error("Newline disallowed in argument.");
  if (/^[A-Za-z0-9_./:=,@%+-]+$/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

function runGhAsync(ghArgs) {
  return new Promise((resolve, reject) => {
    const cfg = readJsonSafe(CONFIG_PATH, {});
    const cmdEnv = { ...process.env, GH_PAGER: "cat", NO_COLOR: "1" };
    if (cfg.githubAccount) cmdEnv.AGY_ACCOUNT = String(cfg.githubAccount).trim();
    const cmdLine = [quoteCmdArg(GH_CMD), ...ghArgs.map(quoteCmdArg)].join(" ");
    const child = spawn("cmd.exe", ["/d", "/s", "/c", `"${cmdLine}"`], {
      cwd: ROOT_DIR,
      windowsHide: true,
      windowsVerbatimArguments: true,
      env: cmdEnv,
    });
    jobState.child = child;
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      jobState.child = null;
      reject(err);
    });
    child.on("close", (code) => {
      jobState.child = null;
      resolve({ code, stdout, stderr });
    });
  });
}

function startBackgroundJob(actionName, fn) {
  if (jobState.running) {
    throw new Error(`Another job (${jobState.action}) is already running.`);
  }
  jobState.running = true;
  jobState.action = actionName;
  jobState.startedAt = new Date().toISOString();
  jobState.finishedAt = null;
  jobState.exitCode = null;
  pushLog(`=== Started: ${actionName} ===`, "accent");

  Promise.resolve()
    .then(fn)
    .then(() => {
      jobState.exitCode = 0;
      pushLog(`=== Completed: ${actionName} ===`, "ok");
    })
    .catch((err) => {
      jobState.exitCode = 1;
      pushLog(`Error: ${err.message}`, "error");
      pushLog(`=== Failed: ${actionName} ===`, "error");
    })
    .finally(() => {
      jobState.running = false;
      jobState.child = null;
      jobState.finishedAt = new Date().toISOString();
    });
}

function buildRestSearchQuery(spec) {
  // Convert emitted gh search flags into GitHub REST search/issues query syntax
  const flags = Array.isArray(spec.flags) ? spec.flags : [];
  const parts = ["is:issue"];
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i];
    if (f === "--state" && flags[i + 1]) { parts.push(`is:${flags[++i]}`); }
    else if (f === "--no-assignee") { parts.push("no:assignee"); }
    else if (f.startsWith("--archived=")) { parts.push(`archived:${f.split("=")[1]}`); }
    else if (f === "--repo" && flags[i + 1]) { parts.push(`repo:${flags[++i]}`); }
    else if (f === "--language" && flags[i + 1]) { parts.push(`language:${flags[++i]}`); }
    else if (f === "--label" && flags[i + 1]) { parts.push(`label:"${flags[++i]}"`); }
    else if (f === "--updated" && flags[i + 1]) { parts.push(`updated:${flags[++i]}`); }
  }
  return parts.join(" ");
}

async function fetchRepoStarsPublic(ownerRepo, cache) {
  if (cache.has(ownerRepo)) return cache.get(ownerRepo);
  try {
    const resp = await fetch(`https://api.github.com/repos/${ownerRepo}`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "github-issues-agent-dashboard",
      },
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    const stars = Number.isFinite(data.stargazers_count) ? data.stargazers_count : null;
    cache.set(ownerRepo, stars);
    return stars;
  } catch {
    return null;
  }
}

async function searchIssuesPublicRest(spec) {
  const q = buildRestSearchQuery(spec);
  const sort = spec.flags?.includes("reactions-+1") ? "reactions-+1" : "updated";
  const apiUrl = `https://api.github.com/search/issues?q=${encodeURIComponent(q)}&sort=${encodeURIComponent(sort)}&order=desc&per_page=15`;
  const resp = await fetch(apiUrl, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "github-issues-agent-dashboard",
    },
  });
  if (!resp.ok) {
    const msg = await resp.text().catch(() => resp.statusText);
    throw new Error(`GitHub public API HTTP ${resp.status}: ${msg.slice(0, 200)}`);
  }
  const data = await resp.json();
  return (data.items || [])
    .filter((item) => !item.pull_request)
    .map((item) => {
      const m = String(item.repository_url || "").match(/\/repos\/([^/]+\/[^/]+)$/);
      return {
        repository: { nameWithOwner: m ? m[1] : "" },
        number: item.number,
        title: item.title,
        url: item.html_url,
        labels: (item.labels || []).map((l) => ({ name: l.name || l })),
        commentsCount: item.comments || 0,
        createdAt: item.created_at,
        updatedAt: item.updated_at,
      };
    });
}

async function handleAction(body) {
  const action = String(body.action || "");
  switch (action) {
    case "pause": {
      const cfg = readJsonSafe(CONFIG_PATH, {});
      cfg.paused = true;
      writeJsonAtomic(CONFIG_PATH, cfg);
      pushLog("Agent PAUSED (checkpoint preserved).");
      return { ok: true, message: "Agent paused. Current checkpoint is preserved." };
    }
    case "resume": {
      const cfg = readJsonSafe(CONFIG_PATH, {});
      cfg.paused = false;
      writeJsonAtomic(CONFIG_PATH, cfg);
      pushLog("Agent RESUMED (ready to continue from checkpoint).");
      return { ok: true, message: "Agent resumed and ready to continue." };
    }
    case "preflight": {
      const budget = runAgentCli(["check-budget"]);
      const identity = runAgentCli(["check-git-identity"]);
      const cp = runAgentCli(["checkpoint-show"]);
      pushLog(`Preflight budget allowed=${budget.allowed} (${budget.draftPrsLast24Hours}/${budget.maxDraftPrsPerDay} today, ${budget.draftPrsLast7Days}/${budget.maxDraftPrsPer7Days} 7d)`);
      pushLog(`Identity: ${identity.name} <${identity.email}> [${identity.source}] valid=${identity.valid}`);
      pushLog(`Checkpoint: active=${cp.active}, phase=${cp.phase}, queryCursor=${cp.queryCursor}, remaining=${cp.shortlist?.length || 0}`);
      if (budget.reasons?.length) pushLog(`Budget notes: ${budget.reasons.join(" | ")}`, "warn");
      if (identity.problems?.length) pushLog(`Identity issues: ${identity.problems.join(" | ")}`, "error");
      return { ok: true, message: "Preflight completed.", data: { budget, identity, cp } };
    }
    case "queries": {
      const q = runAgentCli(["queries"]);
      pushLog(`Next queries (cursor ${q.queryCursor} -> ${q.nextQueryCursor} of ${q.totalQueryBuckets}):`);
      for (const spec of q.queries || []) {
        pushLog(`  [${spec.source}] lang=${spec.language || "any"} label="${spec.label || "-"}"`);
      }
      return { ok: true, message: `Loaded ${q.queries?.length || 0} rotated search queries.`, data: q };
    }
    case "cleanup-worktrees": {
      const res = runAgentCli(["cleanup-worktrees"]);
      pushLog(`Cleaned ${res.removed.length} item(s) from worktrees\\.`);
      return { ok: true, message: `Cleaned ${res.removed.length} item(s) from worktrees\\.`, data: res };
    }
    case "reset-cursor": {
      const cp = readJsonSafe(CHECKPOINT_PATH, {});
      cp.queryCursor = 0;
      cp.updatedAt = new Date().toISOString();
      writeJsonAtomic(CHECKPOINT_PATH, cp);
      pushLog("Search queryCursor reset to 0.");
      return { ok: true, message: "Search query cursor reset to 0." };
    }
    case "clear-checkpoint": {
      const res = runAgentCli(["checkpoint-clear", "--summary", "Cleared via web dashboard"]);
      pushLog(`Checkpoint cleared. Next queryCursor=${res.checkpoint?.queryCursor ?? 0}.`);
      return { ok: true, message: "Active checkpoint cleared.", data: res };
    }
    case "delete-ledger-entry": {
      const issueKey = String(body.issue || "").trim();
      if (!issueKey) throw new Error("Missing issue key.");
      const ledger = readJsonSafe(LEDGER_PATH, { issues: {}, repoCooldowns: {}, prHistory: [] });
      if (!ledger.issues || !(issueKey in ledger.issues)) {
        throw new Error(`Issue "${issueKey}" not found in ledger.`);
      }
      delete ledger.issues[issueKey];
      ledger.updatedAt = new Date().toISOString();
      writeJsonAtomic(LEDGER_PATH, ledger);
      pushLog(`Removed ledger entry: ${issueKey}`);
      return { ok: true, message: `Removed ${issueKey} from ledger.` };
    }
    case "reset-ledger": {
      writeJsonAtomic(LEDGER_PATH, {
        version: 1,
        issues: {},
        repoCooldowns: {},
        prHistory: [],
        updatedAt: new Date().toISOString(),
      });
      pushLog("Ledger reset to empty.", "warn");
      return { ok: true, message: "Ledger reset." };
    }
    case "auto-tune": {
      const res = runAgentCli(["auto-tune"]);
      pushLog(`Auto-tune: ${res.note}`);
      for (const ch of res.changes || []) {
        pushLog(`  ${ch.field}: ${ch.before} -> ${ch.after} (${ch.reason})`, "accent");
      }
      return { ok: true, message: res.note || "Auto-tune complete.", data: res };
    }
    case "decide-upgrade": {
      const id = String(body.id || "").trim();
      const decision = String(body.decision || "").trim();
      const res = runAgentCli(["decide-upgrade", "--id", id, "--decision", decision]);
      pushLog(`Upgrade ${id} marked ${decision}.`);
      return { ok: true, message: `Upgrade ${id} marked ${decision}.`, data: res };
    }
    case "unblock-repo": {
      const repo = String(body.repo || "").trim();
      const mem = readJsonSafe(MEMORY_PATH, { autoBlockedRepos: {} });
      if (mem.autoBlockedRepos && repo in mem.autoBlockedRepos) {
        delete mem.autoBlockedRepos[repo];
        mem.updatedAt = new Date().toISOString();
        writeJsonAtomic(MEMORY_PATH, mem);
        pushLog(`Unblocked repo: ${repo}`);
        return { ok: true, message: `Unblocked ${repo}.` };
      }
      throw new Error(`Repo "${repo}" is not in autoBlockedRepos.`);
    }
    case "add-lesson": {
      const issue = String(body.issue || "global/agent#0").trim();
      const lesson = String(body.lesson || "").trim();
      const category = String(body.category || "general").trim();
      const scope = String(body.scope || "global").trim();
      const language = String(body.language || "").trim();
      if (!lesson) throw new Error("Lesson text is required.");
      const cliArgs = [
        "learn", "--issue", issue, "--outcome", "skipped",
        "--category", category, "--scope", scope, "--lesson", lesson,
      ];
      if (language) cliArgs.push("--language", language);
      const res = runAgentCli(cliArgs);
      pushLog(`Saved learned lesson: ${lesson.slice(0, 80)}`);
      return { ok: true, message: "Lesson saved to memory.json.", data: res };
    }
    case "open-runs": {
      fs.mkdirSync(RUNS_DIR, { recursive: true });
      spawn("explorer.exe", [RUNS_DIR], { detached: true, stdio: "ignore" }).unref();
      pushLog(`Opened runs folder: ${RUNS_DIR}`);
      return { ok: true, message: "Opened runs folder in File Explorer." };
    }
    case "check-gh-auth": {
      startBackgroundJob("check-gh-auth", async () => {
        const res = await runGhAsync(["auth", "status"]);
        if (res.stdout) pushLog(res.stdout);
        if (res.stderr) pushLog(res.stderr, res.code === 0 ? "info" : "warn");
        if (res.code !== 0) {
          throw new Error(
            "gh CLI is not signed in outside Antigravity. Note: 'Scan Issues (Live)' still works standalone via GitHub's public REST API (10 req/min); Draft PR creation uses dontknowtoknown-creator inside Antigravity."
          );
        }
      });
      return { ok: true, message: "Checking GitHub auth in Console..." };
    }
    case "scan-live": {
      const cfg = readJsonSafe(CONFIG_PATH, {});
      if (cfg.paused) {
        throw new Error("Agent is paused. Click Resume before scanning.");
      }
      startBackgroundJob("scan-live", async () => {
        const q = runAgentCli(["queries"]);
        const batch = (q.queries || []).slice(0, 2);
        pushLog(`Checking GitHub auth and running ${batch.length} query bucket(s) from cursor ${q.queryCursor}...`);
        const combined = [];
        let usePublicRest = false;
        for (const spec of batch) {
          if (!usePublicRest) {
            pushLog(`Running gh search (${spec.language || "any"} / ${spec.label || "allowlist"})...`);
            const res = await runGhAsync(spec.flags);
            if (res.code === 0) {
              const arr = JSON.parse(res.stdout || "[]");
              pushLog(`  -> Found ${arr.length} raw open unassigned issue(s).`);
              combined.push(...arr);
              continue;
            }
            if (/auth login|not logged in/i.test(res.stderr + res.stdout)) {
              usePublicRest = true;
              pushLog("gh CLI not authenticated standalone — switching to GitHub public REST API (read-only, no login needed).", "warn");
            } else {
              throw new Error((res.stderr || res.stdout || "gh search failed").slice(0, 400));
            }
          }
          pushLog(`Running public API search (${spec.language || "any"} / ${spec.label || "allowlist"})...`);
          const arr = await searchIssuesPublicRest(spec);
          pushLog(`  -> Found ${arr.length} raw open unassigned issue(s).`);
          combined.push(...arr);
        }
        fs.mkdirSync(WORKTREES_DIR, { recursive: true });
        const searchFile = path.join(WORKTREES_DIR, "_dashboard_search.json");
        const shortlistFile = path.join(WORKTREES_DIR, "_dashboard_shortlist.json");
        writeJsonAtomic(searchFile, combined);
        const filtered = runAgentCli(["filter-search", "--input", searchFile, "--limit", "12"]);
        let shortlisted = filtered.shortlist || [];
        // Pre-filter repos below minStars so tiny 0-2 star repos don't crowd the shortlist
        const minStars = Number(cfg.minStars ?? 50);
        if (usePublicRest && minStars > 0 && shortlisted.length > 0) {
          const starCache = new Map();
          const kept = [];
          for (const item of shortlisted) {
            if (item.isAllowlisted) { kept.push(item); continue; }
            const stars = await fetchRepoStarsPublic(item.ownerRepo, starCache);
            if (stars !== null && stars < minStars) {
              pushLog(`  - Skipped ${item.issue} (${stars} stars < min ${minStars}).`, "warn");
              continue;
            }
            kept.push(item);
          }
          shortlisted = kept;
        }
        pushLog(`Filtered: ${shortlisted.length} shortlisted, ${filtered.skippedCount} skipped.`);
        if (shortlisted.length > 0) {
          writeJsonAtomic(shortlistFile, shortlisted);
          runAgentCli([
            "checkpoint-save",
            "--phase",
            "stage1_inspect",
            "--query-cursor",
            String(q.nextQueryCursor ?? 0),
            "--shortlist-file",
            shortlistFile,
          ]);
          for (const item of shortlisted) {
            pushLog(`  + ${item.issue}: ${item.title}`);
          }
          pushLog("Saved shortlist to checkpoint.json — ready to continue inside Antigravity.");
        } else {
          pushLog("No new eligible candidates in this query batch.", "warn");
        }
      });
      return { ok: true, message: "Live discovery started — watch Console for results." };
    }
    case "stop-job": {
      if (!jobState.running || !jobState.child) {
        return { ok: true, message: "No active job to stop." };
      }
      jobState.child.kill("SIGTERM");
      pushLog(`Stop signal sent to ${jobState.action}.`, "warn");
      return { ok: true, message: `Stopping ${jobState.action}...` };
    }
    case "solve-issue": {
      const cfg = readJsonSafe(CONFIG_PATH, {});
      if (cfg.paused) {
        throw new Error("Agent is paused. Click Resume before starting a solve.");
      }
      const cp = readJsonSafe(CHECKPOINT_PATH, {
        version: 1,
        active: false,
        runId: null,
        phase: "idle",
        queryCursor: 0,
        shortlist: [],
        currentIssue: null,
      });
      const requested = String(body.issue || "").trim();
      const shortlist = Array.isArray(cp.shortlist) ? [...cp.shortlist] : [];
      let chosen = null;

      if (!requested) {
        // Global "Solve Next Issue": resume currentIssue if active, else pop #1 from shortlist
        if (cp.active && cp.currentIssue?.issue) {
          chosen = cp.currentIssue;
        } else if (shortlist.length > 0) {
          chosen = shortlist.shift();
        } else {
          throw new Error("Upcoming queue is empty. Click 'Scan Issues (Live)' first.");
        }
      } else {
        // Specific issue requested
        if (cp.currentIssue?.issue === requested) {
          chosen = cp.currentIssue;
        } else {
          const idx = shortlist.findIndex(
            (x) => (x.issue || `${x.ownerRepo}#${x.number}`) === requested
          );
          if (idx !== -1) {
            chosen = shortlist.splice(idx, 1)[0];
          } else {
            const links = issueLinks(requested);
            if (!links.ownerRepo) throw new Error(`Invalid issue key "${requested}".`);
            chosen = {
              issue: requested,
              ownerRepo: links.ownerRepo,
              number: links.number,
              title: body.title || requested,
              url: links.issueUrl,
              labels: [],
              commentsCount: 0,
              warnings: [],
            };
          }
          // Put any previously active issue back at front of shortlist so nothing is lost
          if (cp.active && cp.currentIssue?.issue && cp.currentIssue.issue !== requested) {
            shortlist.unshift({
              issue: cp.currentIssue.issue,
              ownerRepo: cp.currentIssue.ownerRepo || issueLinks(cp.currentIssue.issue).ownerRepo,
              number: cp.currentIssue.number || issueLinks(cp.currentIssue.issue).number,
              title: cp.currentIssue.title || cp.currentIssue.issue,
              url: cp.currentIssue.url || issueLinks(cp.currentIssue.issue).issueUrl,
              labels: cp.currentIssue.labels || [],
              commentsCount: cp.currentIssue.commentsCount ?? 0,
              warnings: [],
            });
          }
        }
      }

      const nowIso = new Date().toISOString();
      const issueKey = chosen.issue || `${chosen.ownerRepo}#${chosen.number}`;
      const links = issueLinks(issueKey);
      const isAlreadySame = cp.active && cp.currentIssue?.issue === issueKey;
      const nextCurrent = isAlreadySame
        ? { ...cp.currentIssue, updatedAt: nowIso }
        : {
            issue: issueKey,
            ownerRepo: chosen.ownerRepo || links.ownerRepo,
            number: chosen.number || links.number,
            title: chosen.title || issueKey,
            url: chosen.url || chosen.issueUrl || links.issueUrl,
            labels: chosen.labels || [],
            commentsCount: chosen.commentsCount ?? 0,
            worktree: null,
            branch: null,
            reproCmd: null,
            reproConfirmedFailed: false,
            stage1Score: null,
            stage2Score: null,
            prUrl: null,
            notes: "Selected via dashboard Solve button — awaiting execution in Antigravity.",
            updatedAt: nowIso,
          };

      const nextCp = {
        ...cp,
        active: true,
        runId: cp.runId || nowIso.replace(/[-:TZ.]/g, "").slice(0, 15),
        phase: isAlreadySame ? (cp.phase || "stage1_inspect") : "stage1_inspect",
        shortlist,
        currentIssue: nextCurrent,
        updatedAt: nowIso,
      };
      writeJsonAtomic(CHECKPOINT_PATH, nextCp);
      const prompt = buildIssueSolvePrompt(cfg, nextCurrent);
      pushLog(`Queued ${issueKey} in Running Now — Solve Prompt ready!`, "accent");
      const budget = runAgentCli(["check-budget"]);
      if (!budget.allowed) {
        pushLog(`Note: PR budget check says: ${(budget.reasons || []).join(" | ")}`, "warn");
      }
      return {
        ok: true,
        issue: issueKey,
        prompt,
        budgetAllowed: budget.allowed,
        budgetReasons: budget.reasons || [],
        message: budget.allowed
          ? `Queued ${issueKey} & prepared its Solve Prompt (paste into Antigravity chat to run).`
          : `Queued ${issueKey} in Running Now (PR budget currently blocked: ${(budget.reasons || []).join("; ")}).`,
      };
    }
    case "unqueue-running": {
      const cp = readJsonSafe(CHECKPOINT_PATH, {});
      if (!cp.active || !cp.currentIssue?.issue) {
        return { ok: true, message: "No active issue to move back." };
      }
      const ci = cp.currentIssue;
      const links = issueLinks(ci.issue);
      const shortlist = Array.isArray(cp.shortlist) ? [...cp.shortlist] : [];
      shortlist.unshift({
        issue: ci.issue,
        ownerRepo: ci.ownerRepo || links.ownerRepo,
        number: ci.number || links.number,
        title: ci.title || ci.issue,
        url: ci.url || links.issueUrl,
        labels: ci.labels || [],
        commentsCount: ci.commentsCount ?? 0,
        warnings: [],
      });
      const nextCp = {
        ...cp,
        active: shortlist.length > 0,
        phase: shortlist.length > 0 ? "stage1_inspect" : "idle",
        shortlist,
        currentIssue: null,
        updatedAt: new Date().toISOString(),
      };
      writeJsonAtomic(CHECKPOINT_PATH, nextCp);
      pushLog(`Moved ${ci.issue} back to Upcoming Queue.`);
      return { ok: true, message: `Moved ${ci.issue} back to Upcoming Queue.` };
    }
    default:
      throw new Error(`Unknown action: "${action}"`);
  }
}

const server = http.createServer(async (req, res) => {
  try {
    if (!isAllowedHost(req.headers.host)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      return res.end("Forbidden host.");
    }
    const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);

    if (req.method === "GET" && url.pathname === "/") {
      const html = fs
        .readFileSync(INDEX_HTML_PATH, "utf8")
        .replace("__CSRF_TOKEN__", CSRF_TOKEN);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      return res.end(html);
    }

    if (req.method === "GET" && url.pathname === "/api/state") {
      return sendJson(res, 200, getFullState());
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/runs/")) {
      const name = decodeURIComponent(url.pathname.slice("/api/runs/".length));
      if (!/^[A-Za-z0-9._-]+\.md$/.test(name)) {
        return sendJson(res, 400, { ok: false, error: "Invalid report filename." });
      }
      const full = path.join(RUNS_DIR, name);
      if (!fs.existsSync(full)) {
        return sendJson(res, 404, { ok: false, error: "Report not found." });
      }
      return sendJson(res, 200, {
        ok: true,
        name,
        content: fs.readFileSync(full, "utf8"),
      });
    }

    if (req.method === "POST") {
      if (!isAllowedOrigin(req.headers.origin)) {
        return sendJson(res, 403, { ok: false, error: "Forbidden origin." });
      }
      if (req.headers["x-dashboard-token"] !== CSRF_TOKEN) {
        return sendJson(res, 403, { ok: false, error: "Invalid dashboard CSRF token." });
      }
      const body = await readBody(req);

      if (url.pathname === "/api/config") {
        const existing = readJsonSafe(CONFIG_PATH, {});
        const updated = validateAndMergeConfig(existing, body);
        writeJsonAtomic(CONFIG_PATH, updated);
        pushLog("Saved updated config.json.");
        return sendJson(res, 200, {
          ok: true,
          message: "Configuration saved.",
          config: updated,
        });
      }

      if (url.pathname === "/api/action") {
        const result = await handleAction(body);
        return sendJson(res, 200, result);
      }
    }

    sendJson(res, 404, { ok: false, error: "Not found." });
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  pushLog(`Dashboard ready at http://${HOST}:${PORT} (root: ${ROOT_DIR})`);
  console.log(`GitHub Issues Agent Dashboard running at http://${HOST}:${PORT}`);
  console.log(`Press Ctrl+C to stop.`);
});
