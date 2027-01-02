#!/usr/bin/env node
/**
 * oss_agent.mjs - Zero-dependency deterministic helper CLI for oss-issue-solver.
 *
 * Pure local logic only (never reads or spawns GitHub tokens). Invoke gh.cmd
 * directly in PowerShell and feed its JSON output to filter-search / score-issue.
 *
 * Commands:
 *   init [--force]
 *   status
 *   check-budget [--strict]
 *   check-git-identity
 *   checkpoint-show
 *   checkpoint-save [--phase <p>] [--run-id <id>] [--query-cursor <n>] [--issue <k>] [--worktree <dir>] [--branch <b>] [--repro-cmd <c>] [--repro-failed <bool>] [--stage1-score <n>] [--stage2-score <n>] [--shortlist-file <f>] [--notes <t>] [--reset]
 *   checkpoint-pop
 *   checkpoint-clear [--summary <text>]
 *   queries [--language python|any|all] [--cursor <n>]
 *   filter-search --input <file.json> [--max-per-repo N] [--limit N]
 *   score-issue --issue-file <file.json> --repo-file <file.json> [--comments-file <f>] [--timeline-file <f>] [--repo-dir <dir>]
 *   scan-policy --repo-dir <path>
 *   audit-diff --repo-dir <path> [--strict]
 *   record --issue <owner/repo#num> --status <status> --stage <1|2> --confidence <0-100> --reason <text> [--pr-url <url>]
 *   memory-show [--repo <owner/repo>] [--language <lang>]
 *   learn --issue <owner/repo#num> --outcome <pr_merged|pr_closed|pr_opened|skipped|failed|policy_blocked> [--language <lang>] [--label <label>] [--test-cmd <cmd>] [--category <c>] [--lesson <t>]
 *   auto-tune [--dry-run]
 *   propose-upgrade --title <t> --category <c> --summary <s> [--patch-file <f>]
 *   decide-upgrade --id <id> --decision <approved|rejected> [--note <t>]
 *   cleanup-worktrees
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_STATE_DIR =
  process.env.OSS_AGENT_STATE_DIR || path.resolve(__dirname, "..");
const UV_PYTHON_CANDIDATE = path.join(
  os.homedir(),
  ".local",
  "bin",
  process.platform === "win32" ? "python3.15.exe" : "python3.15"
);

const DEFAULT_CONFIG = {
  version: 1,
  stateDir: DEFAULT_STATE_DIR,
  languages: ["python", "javascript", "typescript"],
  preferLanguages: ["python"],
  includeAnyInstalledLanguage: true,
  searchLabels: ["good first issue", "help wanted", "bug"],
  allowlistRepos: [],
  denylistRepos: [],
  minStars: 50,
  maxStars: 100000,
  maxRepoInactiveDays: 180,
  maxIssueComments: 15,
  maxIssueAgeDays: 365,
  maxIssuesPerRepoPerRun: 2,
  skipDocsOnly: true,
  allowedLicenses: [
    "MIT",
    "Apache-2.0",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "ISC",
    "MPL-2.0",
    "0BSD",
    "Unlicense",
  ],
  stage1MinConfidence: 80,
  stage2MinConfidence: 90,
  maxDeepEvaluationsPerRun: 5,
  maxDraftPrsPerRun: 1,
  maxDraftPrsPerDay: 1,
  maxDraftPrsPer7Days: 2,
  repoCooldownDays: 14,
  retryBlockedIssueDays: 30,
  maxFilesChanged: 8,
  maxDiffLines: 250,
  paused: false,
  unlimitedBudget: false,
  gitAuthorName: "",
  gitAuthorEmail: "",
  disclosureFooter:
    "Disclosure: This Draft PR was prepared with automated AI assistance after verifying a reproduction test and relevant local tests. Please review carefully and feel free to close if it does not match project preferences.",
};

const DEFAULT_LEDGER = {
  version: 1,
  issues: {},
  repoCooldowns: {},
  prHistory: [],
  updatedAt: null,
};

const DEFAULT_CHECKPOINT = {
  version: 1,
  active: false,
  runId: null,
  phase: "idle",
  queryCursor: 0,
  lastCompletedRun: null,
  shortlist: [],
  currentIssue: null,
  updatedAt: null,
};

const DEFAULT_MEMORY = {
  version: 1,
  lessons: [],
  repoProfiles: {},
  bucketStats: {},
  autoBlockedRepos: {},
  tuningHistory: [],
  upgrades: [],
  updatedAt: null,
};

// Immutable safety constitution: auto-tuning can never violate these bounds.
const SAFETY_FLOORS = {
  stage1MinConfidence: [75, 95],
  stage2MinConfidence: [88, 98],
  maxDraftPrsPerDay: [0, 2],
  maxDraftPrsPer7Days: [0, 5],
};

const BAD_LABELS = new Set([
  "wontfix",
  "won't fix",
  "duplicate",
  "invalid",
  "question",
  "discussion",
  "rfc",
  "blocked",
  "on hold",
  "needs triage",
  "needs-triage",
  "needs design",
  "needs-design",
  "needs more info",
  "needs-more-info",
  "needs info",
  "waiting for response",
  "stale",
  "security",
  "bounty",
  "epic",
  "meta",
  "enhancement-request",
  "dependencies",
]);

const CONTEST_LABEL_REGEX = /\b(?:wocs|swoc\d*|gssoc\d*|hacktoberfest|iwoc\d*)\b/i;

const DOCS_ONLY_LABELS = new Set([
  "documentation",
  "docs",
  "doc",
  "translation",
  "translations",
  "typo",
  "good-first-doc",
]);

const DOCS_ONLY_TITLE_REGEX =
  /^\s*(?:docs?(?:\([^)]*\))?:|document\s+|readme:|update\s+(?:readme|docs|documentation)|add\s+(?:docs|documentation|an?\s+example\s+for)|show\s+.*readme|translate\b|translation\b)/i;

const AI_BAN_PATTERNS = [
  /\b(?:no|ban(?:ned|ning)?|prohibit(?:ed|s)?|forbid(?:den|s)?|disallow(?:ed|s)?|do not (?:accept|allow|submit|open|use)|don't (?:accept|allow|submit|open|use)|reject(?:ed|s)?)\b[^.\n]{0,45}\b(?:ai|llm|llms|chatgpt|claude|copilot|gemini|generative ai|ai[- ]generated|ai[- ]assisted|machine[- ]generated)\b(?![- ]?session\b|\s+`?(?:co-authored-by|trailer|session)\b|\s+(?:trailers?|attribution|footers?)\b)[^.\n]{0,30}\b(?:prs?|pull requests?|contributions?|patches?|submissions?|code)?/i,
  /\b(?:ai|llm|ai[- ]generated|generative ai)\b[^.\n]{0,35}\b(?:is|are)\s+(?:not allowed|prohibited|banned|forbidden|discouraged|unwelcome)\b/i,
];

const UNSOLICITED_PR_PATTERNS = [
  /\b(?:no|do not|don't)\s+(?:accept|allow|submit|open|send)\s+(?:unsolicited|drive[- ]by|random)\s+(?:prs?|pull requests?|contributions?)\b/i,
  /\bunsolicited\s+(?:prs?|pull requests?)\s+(?:are|will be)\s+(?:closed|rejected|ignored|not accepted)\b/i,
];

const ASSIGNMENT_REQUIRED_PATTERNS = [
  /\b(?:must|need(?:s)? to|please)\s+(?:be assigned|get assigned|wait to be assigned|request assignment|claim the issue)\b[^.\n]{0,50}\b(?:before|prior to)\b[^.\n]{0,30}\b(?:pr|pull request|submit|open|start|work)/i,
  /\b(?:do not|don't)\s+(?:open|submit|create|send)\s+(?:a\s+)?(?:pr|pull request)\b[^.\n]{0,40}\b(?:without|until|unless)\b[^.\n]{0,40}\b(?:assign|approv|confirm|ask|go[- ]ahead)/i,
  /\bwait for\s+(?:a\s+)?maintainer\b[^.\n]{0,40}\b(?:assign|approv|confirm|go[- ]ahead)/i,
  /\bprs?\s+(?:from unassigned|without (?:prior )?assignment)\b[^.\n]{0,30}\b(?:closed|rejected|not accepted)\b/i,
];

const SOFT_POLICY_PATTERNS = [
  {
    tag: "ai_disclosure_requested",
    regex: /\b(?:disclose|mention|note|declare|label)\b[^.\n]{0,35}\b(?:ai|llm|copilot|chatgpt|claude|automated)\b/i,
    note: "Repository mentions disclosing AI/LLM assistance.",
  },
  {
    tag: "dco_or_cla",
    regex: /\b(?:signed-off-by|developer certificate of origin|\bdco\b|contributor license agreement|\bcla\b)\b/i,
    note: "Repository mentions DCO/Signed-off-by or CLA.",
  },
  {
    tag: "claim_issue_recommended",
    regex: /\b(?:comment|ask|claim)\b[^.\n]{0,35}\b(?:on the issue|before working|to avoid duplicate)\b/i,
    note: "Repository recommends claiming issues before working (soft note).",
  },
];

const ACTIVE_CLAIM_COMMENT_PATTERNS = [
  /\b(?:i'?m|i am|we'?re|we are)\s+(?:currently\s+)?(?:working on|looking into|fixing|taking)\s+(?:this|it|a fix|a pr)\b/i,
  /\b(?:i'?ll|i will)\s+(?:take this|work on this|submit a pr|open a pr|fix this)\b/i,
  /\b(?:pr|pull request)\s+(?:is\s+)?(?:coming|on the way|in progress|submitted|opened)\b/i,
  /\bassign(?:ed)?\s+to\s+me\b/i,
];

const SOFT_CLAIM_COMMENT_PATTERNS = [
  /\b(?:can i|may i|could i|mind if i)\s+(?:work on|take|fix|submit a pr)\b/i,
  /\bplease assign\b/i,
];

const SECRET_PATTERNS = [
  /ghp_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /sk-[A-Za-z0-9_-]{20,}/,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
  /\b(?:password|passwd|secret|api_key|apikey|access_token)\s*[:=]\s*["'][A-Za-z0-9/+_=.-]{12,}["']/i,
];

const PROTECTED_PATH_REGEXES = [
  /^\.github\/workflows\//i,
  /^\.github\/CODEOWNERS$/i,
  /^LICENSE(\..+)?$/i,
  /^SECURITY\.md$/i,
  /(^|\/)\.env(\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /(^|\/)id_rsa/i,
];

const LOCKFILE_REGEXES = [
  /(^|\/)package-lock\.json$/i,
  /(^|\/)pnpm-lock\.yaml$/i,
  /(^|\/)yarn\.lock$/i,
  /(^|\/)uv\.lock$/i,
  /(^|\/)poetry\.lock$/i,
  /(^|\/)Pipfile\.lock$/i,
  /(^|\/)Cargo\.lock$/i,
  /(^|\/)go\.sum$/i,
];

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function getPaths(stateDir = DEFAULT_STATE_DIR) {
  return {
    stateDir,
    configPath: path.join(stateDir, "config.json"),
    ledgerPath: path.join(stateDir, "ledger.json"),
    checkpointPath: path.join(stateDir, "checkpoint.json"),
    memoryPath: path.join(stateDir, "memory.json"),
    upgradesDir: path.join(stateDir, "upgrades"),
    runsDir: path.join(stateDir, "runs"),
    worktreesDir: path.join(stateDir, "worktrees"),
  };
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
}

function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, filePath);
}

function loadConfig(stateDir = DEFAULT_STATE_DIR) {
  const { configPath } = getPaths(stateDir);
  if (!fs.existsSync(configPath)) return { ...DEFAULT_CONFIG, stateDir };
  return { ...DEFAULT_CONFIG, ...readJson(configPath, {}), stateDir };
}

function loadLedger(stateDir = DEFAULT_STATE_DIR) {
  const { ledgerPath } = getPaths(stateDir);
  const raw = readJson(ledgerPath, DEFAULT_LEDGER);
  return {
    version: raw.version || 1,
    issues: raw.issues || {},
    repoCooldowns: raw.repoCooldowns || {},
    prHistory: Array.isArray(raw.prHistory) ? raw.prHistory : [],
    updatedAt: raw.updatedAt || null,
  };
}

function loadCheckpoint(stateDir = DEFAULT_STATE_DIR) {
  const { checkpointPath } = getPaths(stateDir);
  const raw = readJson(checkpointPath, DEFAULT_CHECKPOINT);
  return {
    ...DEFAULT_CHECKPOINT,
    ...raw,
    shortlist: Array.isArray(raw.shortlist) ? raw.shortlist : [],
  };
}

function loadMemory(stateDir = DEFAULT_STATE_DIR) {
  const { memoryPath } = getPaths(stateDir);
  const raw = readJson(memoryPath, DEFAULT_MEMORY);
  return {
    version: raw.version || 1,
    lessons: Array.isArray(raw.lessons) ? raw.lessons : [],
    repoProfiles: raw.repoProfiles || {},
    bucketStats: raw.bucketStats || {},
    autoBlockedRepos: raw.autoBlockedRepos || {},
    tuningHistory: Array.isArray(raw.tuningHistory) ? raw.tuningHistory : [],
    upgrades: Array.isArray(raw.upgrades) ? raw.upgrades : [],
    updatedAt: raw.updatedAt || null,
  };
}

function computeBucketScore(stats) {
  if (!stats) return 0.5;
  const attempts = Math.max(0, stats.attempts || 0);
  const reward =
    (stats.prMerged || 0) * 3 +
    (stats.prOpened || 0) * 1.2 -
    (stats.prClosed || 0) * 1.5 -
    (stats.policyBlocks || 0) * 2;
  const raw = (reward + 2.5) / (attempts + 5);
  return Math.max(0, Math.min(1, Number(raw.toFixed(3))));
}

function commandExists(bin) {
  const res = spawnSync("where.exe", [bin], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 5000,
  });
  if (res.status !== 0) return null;
  const first = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!first) return null;
  if (/\\WindowsApps\\python/i.test(first)) return null;
  return first;
}

function detectToolchains() {
  const pythonUv = fs.existsSync(UV_PYTHON_CANDIDATE) ? UV_PYTHON_CANDIDATE : null;
  return {
    git: commandExists("git"),
    python: pythonUv || commandExists("python") || null,
    uv: commandExists("uv"),
    node: commandExists("node"),
    npm: commandExists("npm"),
    pnpm: commandExists("pnpm"),
    yarn: commandExists("yarn"),
    go: commandExists("go"),
    cargo: commandExists("cargo"),
    rustc: commandExists("rustc"),
    dotnet: commandExists("dotnet"),
    java: commandExists("java"),
    ruby: commandExists("ruby"),
    php: commandExists("php"),
  };
}

function isLanguageSupported(language, toolchains) {
  if (!language) return false;
  const lang = language.toLowerCase();
  if (lang === "python") return Boolean(toolchains.python || toolchains.uv);
  if (lang === "javascript" || lang === "typescript") {
    return Boolean(toolchains.node && toolchains.npm);
  }
  if (lang === "go") return Boolean(toolchains.go);
  if (lang === "rust") return Boolean(toolchains.cargo && toolchains.rustc);
  if (lang === "c#" || lang === "csharp") return Boolean(toolchains.dotnet);
  if (lang === "java" || lang === "kotlin") return Boolean(toolchains.java);
  if (lang === "ruby") return Boolean(toolchains.ruby);
  if (lang === "php") return Boolean(toolchains.php);
  return false;
}

function checkGitIdentity(config = {}) {
  const runGit = (key) => {
    const res = spawnSync("git", ["config", "--global", key], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    return (res.stdout || "").trim();
  };
  const cfgName = String(config.gitAuthorName || "").trim();
  const cfgEmail = String(config.gitAuthorEmail || "").trim();
  const name = cfgName || runGit("user.name");
  const email = cfgEmail || runGit("user.email");
  const source = cfgEmail || cfgName ? "config.json" : "git-global";
  const emailRegex = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
  const problems = [];
  if (!name) problems.push("git author name is empty (set gitAuthorName in config.json or git config --global user.name)");
  if (!email) {
    problems.push("git author email is empty (set gitAuthorEmail in config.json or git config --global user.email)");
  } else if (!emailRegex.test(email)) {
    problems.push(`git author email "${email}" (from ${source}) is not a valid email address`);
  }
  return { name, email, source, valid: problems.length === 0, problems };
}

function computeBudget(config, ledger) {
  const now = Date.now();
  const dayMs = 86400000;
  const sevenDaysAgo = now - 7 * dayMs;
  const oneDayAgo = now - dayMs;

  const prTimes = (ledger.prHistory || [])
    .map((e) => Date.parse(e.at))
    .filter((t) => Number.isFinite(t));

  const draftPrsLast7Days = prTimes.filter((t) => t >= sevenDaysAgo).length;
  const draftPrsLast24Hours = prTimes.filter((t) => t >= oneDayAgo).length;

  const reasons = [];
  if (config.paused) {
    reasons.push("Agent is paused via config.json / dashboard.");
  }
  const unlimited = Boolean(config.unlimitedBudget);
  if (!unlimited && draftPrsLast24Hours >= config.maxDraftPrsPerDay) {
    reasons.push(
      `Daily Draft PR limit reached (${draftPrsLast24Hours}/${config.maxDraftPrsPerDay}).`
    );
  }
  if (!unlimited && draftPrsLast7Days >= config.maxDraftPrsPer7Days) {
    reasons.push(
      `7-day Draft PR limit reached (${draftPrsLast7Days}/${config.maxDraftPrsPer7Days}).`
    );
  }

  const activeRepoCooldowns = {};
  const cooldownMs = (config.repoCooldownDays || 0) * dayMs;
  if (!unlimited && cooldownMs > 0) {
    for (const [repo, iso] of Object.entries(ledger.repoCooldowns || {})) {
      const ts = Date.parse(iso);
      if (Number.isFinite(ts) && now - ts < cooldownMs) {
        activeRepoCooldowns[repo] = {
          lastPrAt: iso,
          daysLeft: Math.ceil((cooldownMs - (now - ts)) / dayMs),
        };
      }
    }
  }

  return {
    allowed: reasons.length === 0,
    paused: Boolean(config.paused),
    unlimitedBudget: unlimited,
    reasons,
    draftPrsLast24Hours,
    maxDraftPrsPerDay: config.maxDraftPrsPerDay,
    draftPrsLast7Days,
    maxDraftPrsPer7Days: config.maxDraftPrsPer7Days,
    maxDraftPrsPerRun: config.maxDraftPrsPerRun,
    activeRepoCooldowns,
  };
}

function daysBetween(isoDate, nowMs = Date.now()) {
  const ts = Date.parse(isoDate);
  if (!Number.isFinite(ts)) return Infinity;
  return (nowMs - ts) / 86400000;
}

function extractSnippet(text, match) {
  const start = Math.max(0, match.index - 20);
  const end = Math.min(text.length, match.index + match[0].length + 25);
  return text.slice(start, end).replace(/\s+/g, " ").trim();
}

function scanPolicyText(fileName, content) {
  const hardBlocks = [];
  const softWarnings = [];
  if (!content) return { hardBlocks, softWarnings };
  const sample = content.slice(0, 20000);

  for (const regex of AI_BAN_PATTERNS) {
    const m = sample.match(regex);
    if (m) {
      hardBlocks.push(
        `policy:${fileName}:ai_restriction ("${extractSnippet(sample, m)}")`
      );
    }
  }
  for (const regex of UNSOLICITED_PR_PATTERNS) {
    const m = sample.match(regex);
    if (m) {
      hardBlocks.push(
        `policy:${fileName}:no_unsolicited_pr ("${extractSnippet(sample, m)}")`
      );
    }
  }
  for (const regex of ASSIGNMENT_REQUIRED_PATTERNS) {
    const m = sample.match(regex);
    if (m) {
      hardBlocks.push(
        `policy:${fileName}:assignment_required ("${extractSnippet(sample, m)}")`
      );
    }
  }
  for (const { tag, regex, note } of SOFT_POLICY_PATTERNS) {
    if (regex.test(sample)) {
      softWarnings.push(`policy:${fileName}:${tag} (${note})`);
    }
  }
  return { hardBlocks, softWarnings };
}

function scanLocalRepoPolicies(repoDir) {
  const relFiles = [
    "CONTRIBUTING.md",
    ".github/CONTRIBUTING.md",
    "AI_POLICY.md",
    ".github/AI_POLICY.md",
    "AGENTS.md",
    "CLAUDE.md",
    "README.md",
    ".github/PULL_REQUEST_TEMPLATE.md",
  ];
  const prTemplateDir = path.join(repoDir, ".github", "PULL_REQUEST_TEMPLATE");
  if (fs.existsSync(prTemplateDir) && fs.statSync(prTemplateDir).isDirectory()) {
    for (const f of fs.readdirSync(prTemplateDir)) {
      if (/\.md$/i.test(f)) relFiles.push(`.github/PULL_REQUEST_TEMPLATE/${f}`);
    }
  }
  const filesChecked = [];
  const hardBlocks = [];
  const softWarnings = [];
  for (const rel of relFiles) {
    const full = path.join(repoDir, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
    filesChecked.push(rel);
    const content = fs.readFileSync(full, "utf8");
    const res = scanPolicyText(rel, content);
    hardBlocks.push(...res.hardBlocks);
    softWarnings.push(...res.softWarnings);
  }
  return {
    pass: hardBlocks.length === 0,
    filesChecked,
    hardBlocks: [...new Set(hardBlocks)],
    softWarnings: [...new Set(softWarnings)],
  };
}

function analyzeIssueSignals(issue, comments) {
  const body = issue.body || "";
  const title = issue.title || "";
  const combined = `${title}\n${body}`;

  const hasCodeBlock = /```[\s\S]*?```/.test(body);
  const hasTraceback =
    /traceback \(most recent call last\)|exception:|typeerror:|valueerror:|keyerror:|attributeerror:|error:|panic:|fatal:/i.test(
      combined
    );
  const hasReproSteps =
    /reproduc|steps to|minimal example|to reproduce|expected behavior|actual behavior|expected:|actual:/i.test(
      combined
    );
  const hasFileOrSymbolRef =
    /`[A-Za-z0-9_./-]+\.(?:py|js|ts|tsx|jsx|go|rs|java|rb|php|cs)`|`[A-Za-z_][A-Za-z0-9_]*\(\)`/.test(
      combined
    );
  const looksLikeDesignOrFeature =
    /^\s*(?:rfc|proposal|feature request|epic|discussion|question)\b|\b(?:should we|what do you think|brainstorm|architecture|roadmap|redesign)\b/i.test(
      title
    );

  const commentHardBlocks = [];
  const commentSoftWarnings = [];
  for (const c of Array.isArray(comments) ? comments : []) {
    const txt = c.body || "";
    const author = c.author?.login || c.user?.login || "unknown";
    if (/\[bot\]$/i.test(author)) continue;
    for (const r of ACTIVE_CLAIM_COMMENT_PATTERNS) {
      const m = txt.match(r);
      if (m) {
        commentHardBlocks.push(
          `claimed_in_comment:${author} ("${extractSnippet(txt, m)}")`
        );
        break;
      }
    }
    for (const r of SOFT_CLAIM_COMMENT_PATTERNS) {
      if (r.test(txt)) {
        commentSoftWarnings.push(`comment_asks_to_claim:${author}`);
        break;
      }
    }
  }

  return {
    bodyLength: body.trim().length,
    commentCount: Array.isArray(comments)
      ? comments.length
      : issue.commentsCount ?? issue.comments ?? 0,
    hasCodeBlock,
    hasTraceback,
    hasReproSteps,
    hasFileOrSymbolRef,
    looksLikeDesignOrFeature,
    commentHardBlocks,
    commentSoftWarnings,
  };
}

function cmdInit(args) {
  const stateDir = args["state-dir"] || DEFAULT_STATE_DIR;
  const force = Boolean(args.force);
  const paths = getPaths(stateDir);
  ensureDir(paths.stateDir);
  ensureDir(paths.runsDir);
  ensureDir(paths.worktreesDir);
  ensureDir(paths.upgradesDir);

  const created = [];
  if (force || !fs.existsSync(paths.configPath)) {
    writeJsonAtomic(paths.configPath, { ...DEFAULT_CONFIG, stateDir });
    created.push(paths.configPath);
  }
  if (force || !fs.existsSync(paths.ledgerPath)) {
    writeJsonAtomic(paths.ledgerPath, DEFAULT_LEDGER);
    created.push(paths.ledgerPath);
  }
  if (force || !fs.existsSync(paths.checkpointPath)) {
    writeJsonAtomic(paths.checkpointPath, DEFAULT_CHECKPOINT);
    created.push(paths.checkpointPath);
  }
  if (force || !fs.existsSync(paths.memoryPath)) {
    writeJsonAtomic(paths.memoryPath, DEFAULT_MEMORY);
    created.push(paths.memoryPath);
  }
  console.log(JSON.stringify({ ok: true, stateDir, created }, null, 2));
}

function cmdStatus(args) {
  const stateDir = args["state-dir"] || DEFAULT_STATE_DIR;
  const config = loadConfig(stateDir);
  const ledger = loadLedger(stateDir);
  const checkpoint = loadCheckpoint(stateDir);
  const memory = loadMemory(stateDir);
  const budget = computeBudget(config, ledger);
  const gitIdentity = checkGitIdentity(config);
  const toolchains = detectToolchains();

  let prMerged = 0;
  let prClosed = 0;
  for (const rp of Object.values(memory.repoProfiles)) {
    prMerged += rp.prMerged || 0;
    prClosed += rp.prClosed || 0;
  }

  const counts = {
    total: 0,
    draft_pr_opened: 0,
    skipped: 0,
    failed: 0,
    evaluated: 0,
  };
  for (const entry of Object.values(ledger.issues)) {
    counts.total++;
    if (entry.status in counts) counts[entry.status]++;
  }
  const recentIssues = Object.entries(ledger.issues)
    .map(([key, val]) => ({ issue: key, ...val }))
    .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0))
    .slice(0, 10);

  console.log(
    JSON.stringify(
      {
        stateDir,
        config: {
          paused: Boolean(config.paused),
          languages: config.languages,
          preferLanguages: config.preferLanguages,
          searchLabels: config.searchLabels,
          allowlistRepos: config.allowlistRepos,
          denylistRepos: config.denylistRepos,
          stage1MinConfidence: config.stage1MinConfidence,
          stage2MinConfidence: config.stage2MinConfidence,
          minStars: config.minStars,
          maxStars: config.maxStars,
          maxIssuesPerRepoPerRun: config.maxIssuesPerRepoPerRun,
        },
        gitIdentity,
        budget,
        checkpoint: {
          active: checkpoint.active,
          runId: checkpoint.runId,
          phase: checkpoint.phase,
          queryCursor: checkpoint.queryCursor,
          remainingShortlist: checkpoint.shortlist.length,
          currentIssue: checkpoint.currentIssue?.issue || null,
          lastCompletedRun: checkpoint.lastCompletedRun,
        },
        toolchains,
        ledgerSummary: counts,
        memorySummary: {
          lessons: memory.lessons.length,
          trackedRepos: Object.keys(memory.repoProfiles).length,
          trackedBuckets: Object.keys(memory.bucketStats).length,
          autoBlockedRepos: Object.keys(memory.autoBlockedRepos).length,
          pendingUpgrades: memory.upgrades.filter((u) => u.status === "pending").length,
          tuningRuns: memory.tuningHistory.length,
          prMerged,
          prClosed,
        },
        recentIssues,
      },
      null,
      2
    )
  );
}

function cmdCheckBudget(args) {
  const stateDir = args["state-dir"] || DEFAULT_STATE_DIR;
  const config = loadConfig(stateDir);
  const ledger = loadLedger(stateDir);
  const budget = computeBudget(config, ledger);
  console.log(JSON.stringify(budget, null, 2));
  if (args.strict && !budget.allowed) process.exit(2);
}

function cmdCheckGitIdentity(args) {
  const stateDir = args["state-dir"] || DEFAULT_STATE_DIR;
  const config = loadConfig(stateDir);
  console.log(JSON.stringify(checkGitIdentity(config), null, 2));
}

function cmdCheckpointShow(args) {
  const stateDir = args["state-dir"] || DEFAULT_STATE_DIR;
  const cp = loadCheckpoint(stateDir);
  const worktreeExists = cp.currentIssue?.worktree
    ? fs.existsSync(cp.currentIssue.worktree)
    : false;
  console.log(JSON.stringify({ ...cp, currentWorktreeExists: worktreeExists }, null, 2));
}

function cmdCheckpointSave(args) {
  const stateDir = args["state-dir"] || DEFAULT_STATE_DIR;
  const { checkpointPath } = getPaths(stateDir);
  const nowIso = new Date().toISOString();
  const prev = args.reset ? { ...DEFAULT_CHECKPOINT, queryCursor: loadCheckpoint(stateDir).queryCursor, lastCompletedRun: loadCheckpoint(stateDir).lastCompletedRun } : loadCheckpoint(stateDir);

  const next = {
    ...prev,
    active: args.active === "false" ? false : true,
    runId: args["run-id"] || prev.runId || nowIso.replace(/[-:]/g, "").slice(0, 15),
    phase: args.phase || prev.phase || "preflight",
    queryCursor:
      args["query-cursor"] !== undefined
        ? parseInt(String(args["query-cursor"]), 10) || 0
        : prev.queryCursor || 0,
    updatedAt: nowIso,
  };

  if (args["shortlist-file"]) {
    const raw = readJson(path.resolve(String(args["shortlist-file"])), []);
    next.shortlist = Array.isArray(raw) ? raw : raw.shortlist || [];
  }

  const hasIssueField =
    args.issue ||
    args.worktree ||
    args.branch ||
    args["repro-cmd"] ||
    args["repro-failed"] !== undefined ||
    args["stage1-score"] !== undefined ||
    args["stage2-score"] !== undefined ||
    args["pr-url"] ||
    args.notes;

  if (hasIssueField) {
    const baseIssue =
      args.issue && prev.currentIssue?.issue && args.issue !== prev.currentIssue.issue
        ? {}
        : prev.currentIssue || {};
    next.currentIssue = {
      ...baseIssue,
      ...(args.issue ? { issue: String(args.issue) } : {}),
      ...(args.worktree ? { worktree: String(args.worktree) } : {}),
      ...(args.branch ? { branch: String(args.branch) } : {}),
      ...(args["repro-cmd"] ? { reproCmd: String(args["repro-cmd"]) } : {}),
      ...(args["repro-failed"] !== undefined
        ? { reproConfirmedFailed: String(args["repro-failed"]) === "true" }
        : {}),
      ...(args["stage1-score"] !== undefined
        ? { stage1Score: parseInt(String(args["stage1-score"]), 10) || 0 }
        : {}),
      ...(args["stage2-score"] !== undefined
        ? { stage2Score: parseInt(String(args["stage2-score"]), 10) || 0 }
        : {}),
      ...(args["pr-url"] ? { prUrl: String(args["pr-url"]) } : {}),
      ...(args.notes ? { notes: String(args.notes) } : {}),
      updatedAt: nowIso,
    };
  }

  writeJsonAtomic(checkpointPath, next);
  console.log(JSON.stringify({ ok: true, checkpoint: next }, null, 2));
}

function cmdCheckpointPop(args) {
  const stateDir = args["state-dir"] || DEFAULT_STATE_DIR;
  const { checkpointPath } = getPaths(stateDir);
  const cp = loadCheckpoint(stateDir);
  if (!cp.shortlist.length) {
    console.log(JSON.stringify({ ok: true, popped: null, remaining: 0 }, null, 2));
    return;
  }
  const popped = cp.shortlist.shift();
  const nowIso = new Date().toISOString();
  cp.active = true;
  cp.phase = "stage1_inspect";
  cp.currentIssue = {
    issue: popped.issue || `${popped.ownerRepo}#${popped.number}`,
    ownerRepo: popped.ownerRepo,
    number: popped.number,
    title: popped.title,
    url: popped.url,
    worktree: null,
    branch: null,
    reproCmd: null,
    reproConfirmedFailed: false,
    stage1Score: null,
    stage2Score: null,
    prUrl: null,
    notes: "Popped from shortlist checkpoint.",
    updatedAt: nowIso,
  };
  cp.updatedAt = nowIso;
  writeJsonAtomic(checkpointPath, cp);
  console.log(
    JSON.stringify({ ok: true, popped: cp.currentIssue, remaining: cp.shortlist.length }, null, 2)
  );
}

function cmdCheckpointClear(args) {
  const stateDir = args["state-dir"] || DEFAULT_STATE_DIR;
  const { checkpointPath } = getPaths(stateDir);
  const cp = loadCheckpoint(stateDir);
  const nowIso = new Date().toISOString();
  const nextCursor =
    args["next-cursor"] !== undefined
      ? parseInt(String(args["next-cursor"]), 10) || 0
      : ((cp.queryCursor || 0) + 1) % 10;
  const cleared = {
    ...DEFAULT_CHECKPOINT,
    active: false,
    queryCursor: nextCursor,
    lastCompletedRun: {
      runId: cp.runId,
      completedAt: nowIso,
      summary: args.summary ? String(args.summary) : "Run finished cleanly.",
    },
    updatedAt: nowIso,
  };
  writeJsonAtomic(checkpointPath, cleared);
  console.log(JSON.stringify({ ok: true, checkpoint: cleared }, null, 2));
}

function cmdQueries(args) {
  const stateDir = args["state-dir"] || DEFAULT_STATE_DIR;
  const languageOverride = args.language
    ? String(args.language).toLowerCase()
    : null;
  const config = loadConfig(stateDir);
  const cp = loadCheckpoint(stateDir);
  const cursor =
    args.cursor !== undefined
      ? parseInt(String(args.cursor), 10) || 0
      : cp.queryCursor || 0;
  const updatedAfter = new Date(
    Date.now() - Math.min(config.maxRepoInactiveDays, 180) * 86400000
  )
    .toISOString()
    .slice(0, 10);

  const langs =
    languageOverride && languageOverride !== "all" && languageOverride !== "any"
      ? [languageOverride]
      : [...new Set([...(config.preferLanguages || []), ...(config.languages || [])])];

  const queries = [];
  for (const repo of config.allowlistRepos || []) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) continue;
    queries.push({
      source: "allowlist",
      flags: [
        "search",
        "issues",
        "--repo",
        repo,
        "--state",
        "open",
        "--no-assignee",
        "--sort",
        "updated",
        "--limit",
        "15",
        "--json",
        "repository,number,title,url,labels,commentsCount,createdAt,updatedAt",
      ],
    });
  }

  for (const label of config.searchLabels || []) {
    for (const lang of langs) {
      const searchSort = label === "bug" ? "reactions-+1" : "reactions-+1";
      queries.push({
        source: "search",
        language: lang,
        label,
        flags: [
          "search",
          "issues",
          "--state",
          "open",
          "--no-assignee",
          "--archived=false",
          "--language",
          lang,
          "--label",
          label,
          "--sort",
          searchSort,
          "--limit",
          "15",
          "--json",
          "repository,number,title,url,labels,commentsCount,createdAt,updatedAt",
        ],
      });
    }
  }

  if (
    (!languageOverride || languageOverride === "any") &&
    config.includeAnyInstalledLanguage
  ) {
    queries.splice(Math.min(3, queries.length), 0, {
      source: "search",
      language: "any",
      label: "good first issue",
      flags: [
        "search",
        "issues",
        "--state",
        "open",
        "--no-assignee",
        "--archived=false",
        "--label",
        "good first issue",
        "--sort",
        "reactions-+1",
        "--limit",
        "15",
        "--json",
        "repository,number,title,url,labels,commentsCount,createdAt,updatedAt",
      ],
    });
  }

  // Rank search buckets by learned success rate (with rotation for exploration)
  const memory = loadMemory(stateDir);
  const allowlistQueries = queries.filter((q) => q.source === "allowlist");
  const searchQueries = queries
    .filter((q) => q.source !== "allowlist")
    .map((q) => {
      const bKey = `${String(q.language || "any").toLowerCase()}|${String(q.label || "any").toLowerCase()}`;
      return { ...q, learnedScore: computeBucketScore(memory.bucketStats[bKey]) };
    });
  const rankedByScore = [...searchQueries].sort((a, b) => b.learnedScore - a.learnedScore);
  const topExploit = rankedByScore.slice(0, 3);
  const topKeys = new Set(topExploit.map((q) => `${q.language}|${q.label}`));
  const explorePool = searchQueries.filter((q) => !topKeys.has(`${q.language}|${q.label}`));
  const offset = explorePool.length > 0 ? cursor % explorePool.length : 0;
  const rotatedExplore = [
    ...explorePool.slice(offset),
    ...explorePool.slice(0, offset),
  ];
  const selected = [...allowlistQueries, ...topExploit, ...rotatedExplore].slice(0, 6);
  const nextCursor =
    explorePool.length > 0
      ? (offset + Math.max(1, 6 - allowlistQueries.length - topExploit.length)) % explorePool.length
      : 0;

  console.log(
    JSON.stringify(
      {
        updatedAfter,
        queryCursor: offset,
        nextQueryCursor: nextCursor,
        totalQueryBuckets: searchQueries.length,
        recommendedMaxQueries: 6,
        queries: selected,
        note: "Invoke each flags list directly via gh CLI, concatenate JSON arrays, and pass to filter-search --input <file.json>.",
      },
      null,
      2
    )
  );
}

function cmdFilterSearch(args) {
  const stateDir = args["state-dir"] || DEFAULT_STATE_DIR;
  const inputPath = path.resolve(String(args.input || ""));
  if (!inputPath || !fs.existsSync(inputPath)) {
    throw new Error(`--input file not found: ${inputPath}`);
  }
  const config = loadConfig(stateDir);
  const ledger = loadLedger(stateDir);
  const memory = loadMemory(stateDir);
  const budget = computeBudget(config, ledger);
  const maxPerRepo = parseInt(
    args["max-per-repo"] || String(config.maxIssuesPerRepoPerRun || 2),
    10
  );
  const limit = parseInt(args.limit || "12", 10);

  const raw = readJson(inputPath, []);
  const items = Array.isArray(raw) ? raw.flat() : [];
  const denylist = new Set(
    (config.denylistRepos || []).map((r) => String(r).toLowerCase())
  );
  const autoBlocked = new Set(
    Object.keys(memory.autoBlockedRepos || {}).map((r) => r.toLowerCase())
  );
  const allowlist = new Set(
    (config.allowlistRepos || []).map((r) => String(r).toLowerCase())
  );
  const nowMs = Date.now();
  const retryMs = (config.retryBlockedIssueDays || 30) * 86400000;

  const seen = new Set();
  const repoCounts = new Map();
  const shortlist = [];
  const skipped = [];

  for (const item of items) {
    const ownerRepo =
      item.repository?.nameWithOwner || item.ownerRepo || null;
    const number = item.number;
    if (!ownerRepo || !number) continue;
    const key = `${ownerRepo}#${number}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const isAllowlisted = allowlist.has(ownerRepo.toLowerCase());
    if (denylist.has(ownerRepo.toLowerCase())) {
      skipped.push({ issue: key, reason: "denylisted_repo" });
      continue;
    }
    if (autoBlocked.has(ownerRepo.toLowerCase())) {
      skipped.push({ issue: key, reason: "auto_blocked_learned" });
      continue;
    }
    if (budget.activeRepoCooldowns[ownerRepo]) {
      skipped.push({ issue: key, reason: "repo_on_cooldown" });
      continue;
    }
    const prev = ledger.issues[key];
    if (prev) {
      if (prev.status === "draft_pr_opened") {
        skipped.push({ issue: key, reason: "already_solved_pr_opened" });
        continue;
      }
      const prevTs = Date.parse(prev.updatedAt || 0);
      if (Number.isFinite(prevTs) && nowMs - prevTs < retryMs) {
        skipped.push({ issue: key, reason: `recent_ledger:${prev.status}` });
        continue;
      }
    }

    const labelNames = (item.labels || []).map((l) =>
      String(l.name || l).toLowerCase()
    );
    const badLabels = labelNames.filter((l) => BAD_LABELS.has(l));
    if (badLabels.length > 0) {
      skipped.push({ issue: key, reason: `bad_labels:${badLabels.join(",")}` });
      continue;
    }
    if (config.skipDocsOnly !== false) {
      const hasBugOrCodeLabel = labelNames.some((l) => l === "bug" || l === "defect");
      const hasDocsLabel = labelNames.some((l) => DOCS_ONLY_LABELS.has(l));
      if (!hasBugOrCodeLabel && (hasDocsLabel || DOCS_ONLY_TITLE_REGEX.test(item.title || ""))) {
        skipped.push({ issue: key, reason: "docs_only_issue" });
        continue;
      }
    }
    const commentsCount = item.commentsCount ?? item.comments ?? 0;
    if (commentsCount > config.maxIssueComments) {
      skipped.push({ issue: key, reason: `too_many_comments:${commentsCount}` });
      continue;
    }
    const ageDays = Math.round(daysBetween(item.createdAt || item.created_at, nowMs));
    if (ageDays > config.maxIssueAgeDays) {
      skipped.push({ issue: key, reason: `issue_too_old:${ageDays}d` });
      continue;
    }

    const countForRepo = repoCounts.get(ownerRepo) || 0;
    if (!isAllowlisted && countForRepo >= maxPerRepo) {
      skipped.push({ issue: key, reason: `per_repo_cap:${maxPerRepo}` });
      continue;
    }
    repoCounts.set(ownerRepo, countForRepo + 1);

    const hasContestLabel = labelNames.some((l) => CONTEST_LABEL_REGEX.test(l));
    shortlist.push({
      issue: key,
      ownerRepo,
      number,
      title: item.title,
      url: item.url,
      labels: labelNames,
      commentsCount,
      issueAgeDays: ageDays,
      isAllowlisted,
      warnings: hasContestLabel ? ["contest_label_high_competition"] : [],
      nextApiCalls: {
        repo: `repos/${ownerRepo}`,
        issue: `repos/${ownerRepo}/issues/${number}`,
        comments:
          commentsCount > 0
            ? `repos/${ownerRepo}/issues/${number}/comments`
            : null,
        timeline: `repos/${ownerRepo}/issues/${number}/timeline`,
      },
    });
  }

  shortlist.sort((a, b) => {
    if (a.isAllowlisted !== b.isAllowlisted) return a.isAllowlisted ? -1 : 1;
    if (a.warnings.length !== b.warnings.length) {
      return a.warnings.length - b.warnings.length;
    }
    return a.commentsCount - b.commentsCount;
  });

  console.log(
    JSON.stringify(
      {
        totalInput: items.length,
        uniqueSeen: seen.size,
        skippedCount: skipped.length,
        shortlistCount: Math.min(limit, shortlist.length),
        shortlist: shortlist.slice(0, limit),
        skippedSample: skipped.slice(0, 20),
      },
      null,
      2
    )
  );
}

function cmdScoreIssue(args) {
  const stateDir = args["state-dir"] || DEFAULT_STATE_DIR;
  const config = loadConfig(stateDir);
  const toolchains = detectToolchains();
  const issue = readJson(path.resolve(String(args["issue-file"] || "")), null);
  const repo = readJson(path.resolve(String(args["repo-file"] || "")), null);
  if (!issue || !repo) {
    throw new Error("--issue-file and --repo-file are required valid JSON files.");
  }

  const comments = args["comments-file"]
    ? readJson(path.resolve(String(args["comments-file"])), issue.comments || [])
    : Array.isArray(issue.comments)
      ? issue.comments
      : [];
  const timeline = args["timeline-file"]
    ? readJson(path.resolve(String(args["timeline-file"])), [])
    : [];

  const allowlist = new Set(
    (config.allowlistRepos || []).map((r) => String(r).toLowerCase())
  );
  const ownerRepo = repo.full_name || repo.nameWithOwner || "";
  const isAllowlisted = allowlist.has(ownerRepo.toLowerCase());
  const hardBlocks = [];
  const softWarnings = [];

  if (repo.archived) hardBlocks.push("repo_archived");
  if (repo.disabled) hardBlocks.push("repo_disabled");
  if (repo.private) hardBlocks.push("repo_private");
  if (repo.is_template) hardBlocks.push("repo_template");
  if (issue.state && String(issue.state).toLowerCase() !== "open") {
    hardBlocks.push(`issue_not_open:${issue.state}`);
  }
  if ((issue.assignees && issue.assignees.length > 0) || issue.assignee) {
    hardBlocks.push("issue_assigned");
  }
  if (issue.pull_request) hardBlocks.push("is_pull_request_not_issue");

  const labelNames = (issue.labels || []).map((l) =>
    String(l.name || l).toLowerCase()
  );
  const badLabels = labelNames.filter((l) => BAD_LABELS.has(l));
  if (badLabels.length > 0) hardBlocks.push(`bad_labels:${badLabels.join(",")}`);
  if (labelNames.some((l) => CONTEST_LABEL_REGEX.test(l))) {
    softWarnings.push("contest_label_high_competition");
  }

  const stars = repo.stargazers_count ?? repo.stargazerCount ?? 0;
  const inactiveDays = Math.round(daysBetween(repo.pushed_at || repo.pushedAt));
  const licenseSpdx =
    repo.license?.spdx_id || repo.licenseInfo?.spdxId || null;
  const language = repo.language || repo.primaryLanguage?.name || null;
  const toolchainOk = isLanguageSupported(language, toolchains);

  if (!toolchainOk) hardBlocks.push(`toolchain_missing:${language || "unknown"}`);
  if (!isAllowlisted) {
    if (stars < config.minStars) {
      hardBlocks.push(`stars_below_min:${stars}<${config.minStars}`);
    }
    if (stars > config.maxStars) {
      hardBlocks.push(`stars_above_max:${stars}>${config.maxStars}`);
    }
    if (inactiveDays > config.maxRepoInactiveDays) {
      hardBlocks.push(`repo_inactive:${inactiveDays}d`);
    }
    if (!licenseSpdx || !config.allowedLicenses.includes(licenseSpdx)) {
      hardBlocks.push(`license_unapproved:${licenseSpdx || "none"}`);
    }
  }

  let openPrRefs = 0;
  let mergedPrRefs = 0;
  let closedPrRefs = 0;
  for (const ev of Array.isArray(timeline) ? timeline : []) {
    if (ev.event === "cross-referenced" && ev.source?.issue?.pull_request) {
      if (ev.source.issue.state === "open") {
        openPrRefs++;
      } else if (ev.source.issue.pull_request.merged_at) {
        mergedPrRefs++;
      } else {
        closedPrRefs++;
      }
    }
  }
  if (openPrRefs > 0) hardBlocks.push(`open_cross_referenced_pr:${openPrRefs}`);
  if (mergedPrRefs > 0) hardBlocks.push(`already_fixed_by_merged_pr:${mergedPrRefs}`);
  if (closedPrRefs > 0) softWarnings.push(`closed_pr_history:${closedPrRefs}`);

  const signals = analyzeIssueSignals(issue, comments);
  hardBlocks.push(...signals.commentHardBlocks);
  softWarnings.push(...signals.commentSoftWarnings);
  if (signals.looksLikeDesignOrFeature) {
    softWarnings.push("looks_like_design_or_feature_request");
  }

  let policyResult = null;
  if (args["repo-dir"]) {
    policyResult = scanLocalRepoPolicies(path.resolve(String(args["repo-dir"])));
    hardBlocks.push(...policyResult.hardBlocks);
    softWarnings.push(...policyResult.softWarnings);
  }

  let preScore = 0;
  if (signals.hasTraceback) preScore += 10;
  if (signals.hasCodeBlock) preScore += 6;
  if (signals.hasReproSteps) preScore += 6;
  if (signals.bodyLength >= 150) preScore += 3;

  if (signals.hasFileOrSymbolRef) preScore += 10;
  if (!signals.looksLikeDesignOrFeature) preScore += 8;
  if (labelNames.some((l) => l === "bug" || l === "good first issue")) {
    preScore += 7;
  }

  if (toolchainOk) preScore += 12;
  const langLower = (language || "").toLowerCase();
  if (["python", "javascript", "typescript"].includes(langLower)) preScore += 8;
  else if (toolchainOk) preScore += 5;

  if (inactiveDays <= 30) preScore += 6;
  else if (inactiveDays <= 90) preScore += 4;
  else preScore += 2;
  if (policyResult?.filesChecked.some((f) => /CONTRIBUTING/i.test(f))) {
    preScore += 4;
  }
  if (labelNames.some((l) => l === "help wanted" || l === "good first issue")) {
    preScore += 5;
  }

  if (openPrRefs === 0 && signals.commentHardBlocks.length === 0) preScore += 8;
  if (signals.commentCount <= 3) preScore += 7;
  else if (signals.commentCount <= 8) preScore += 4;

  if (softWarnings.includes("looks_like_design_or_feature_request")) {
    preScore = Math.max(0, preScore - 15);
  }
  if (softWarnings.includes("contest_label_high_competition")) {
    preScore = Math.max(0, preScore - 10);
  }

  console.log(
    JSON.stringify(
      {
        issue: `${ownerRepo}#${issue.number}`,
        title: issue.title,
        preScore,
        stage1Threshold: config.stage1MinConfidence,
        eligibleForDeepEval:
          hardBlocks.length === 0 && preScore >= Math.min(config.stage1MinConfidence - 15, 65),
        hardBlocks: [...new Set(hardBlocks)],
        softWarnings: [...new Set(softWarnings)],
        repo: {
          language,
          defaultBranch: repo.default_branch || repo.defaultBranchRef?.name,
          stars,
          inactiveDays,
          license: licenseSpdx,
        },
        signals: {
          ...signals,
          openPrRefs,
          mergedPrRefs,
          closedPrRefs,
        },
        policyFilesChecked: policyResult?.filesChecked || [],
      },
      null,
      2
    )
  );
}

function cmdScanPolicy(args) {
  const repoDir = path.resolve(String(args["repo-dir"] || ""));
  if (!repoDir || !fs.existsSync(repoDir)) {
    throw new Error(`--repo-dir does not exist: ${repoDir}`);
  }
  const result = scanLocalRepoPolicies(repoDir);
  console.log(JSON.stringify(result, null, 2));
}

function cmdRecord(args) {
  const stateDir = args["state-dir"] || DEFAULT_STATE_DIR;
  const issueKey = String(args.issue || "").trim();
  const status = String(args.status || "").trim();
  const stage = parseInt(args.stage || "1", 10);
  const confidence = parseInt(args.confidence || "0", 10);
  const reason = String(args.reason || "").trim();
  const prUrl = args["pr-url"] ? String(args["pr-url"]).trim() : null;
  const title = args.title ? String(args.title).trim() : null;

  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+$/.test(issueKey)) {
    throw new Error(
      `Invalid --issue "${issueKey}". Expected format owner/repo#123.`
    );
  }
  const allowedStatuses = new Set([
    "draft_pr_opened",
    "skipped",
    "failed",
    "evaluated",
  ]);
  if (!allowedStatuses.has(status)) {
    throw new Error(
      `Invalid --status "${status}". Allowed: ${[...allowedStatuses].join(", ")}`
    );
  }
  if (!reason) throw new Error("--reason is required.");

  const { ledgerPath } = getPaths(stateDir);
  const ledger = loadLedger(stateDir);
  const nowIso = new Date().toISOString();
  const [ownerRepo, numStr] = issueKey.split("#");
  const prev = ledger.issues[issueKey];

  ledger.issues[issueKey] = {
    status,
    stage: Number.isFinite(stage) ? stage : 1,
    confidence: Number.isFinite(confidence) ? confidence : 0,
    reason,
    title: title || prev?.title || null,
    ownerRepo,
    number: parseInt(numStr, 10),
    issueUrl: `https://github.com/${ownerRepo}/issues/${numStr}`,
    repoUrl: `https://github.com/${ownerRepo}`,
    prUrl: prUrl || prev?.prUrl || null,
    attempts: (prev?.attempts || 0) + 1,
    firstSeenAt: prev?.firstSeenAt || nowIso,
    updatedAt: nowIso,
  };

  if (status === "draft_pr_opened") {
    ledger.repoCooldowns[ownerRepo] = nowIso;
    ledger.prHistory.push({
      issue: issueKey,
      repo: ownerRepo,
      prUrl,
      confidence: Number.isFinite(confidence) ? confidence : 0,
      at: nowIso,
    });
  }
  ledger.updatedAt = nowIso;
  writeJsonAtomic(ledgerPath, ledger);

  console.log(
    JSON.stringify({ ok: true, issue: issueKey, entry: ledger.issues[issueKey] }, null, 2)
  );
}

function cmdAuditDiff(args) {
  const stateDir = args["state-dir"] || DEFAULT_STATE_DIR;
  const repoDir = path.resolve(String(args["repo-dir"] || ""));
  if (!repoDir || !fs.existsSync(repoDir)) {
    throw new Error(`--repo-dir does not exist: ${repoDir}`);
  }
  const config = loadConfig(stateDir);
  const blockers = [];
  const warnings = [];

  const statusOut = execFileSync("git", ["status", "--porcelain=v1", "-uall"], {
    cwd: repoDir,
    encoding: "utf8",
    windowsHide: true,
  });

  const statusLines = statusOut
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  const files = statusLines.map((line) => ({
    code: line.slice(0, 2),
    path: line.slice(3).trim().replace(/^"(.*)"$/, "$1"),
  }));

  const numstatOut = execFileSync("git", ["diff", "HEAD", "--numstat"], {
    cwd: repoDir,
    encoding: "utf8",
    windowsHide: true,
  });
  let insertions = 0;
  let deletions = 0;
  for (const line of numstatOut.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [add, del] = line.split("\t");
    if (add !== "-") insertions += parseInt(add, 10) || 0;
    if (del !== "-") deletions += parseInt(del, 10) || 0;
  }

  for (const uf of files.filter((f) => f.code === "??")) {
    const abs = path.join(repoDir, uf.path);
    try {
      const stat = fs.statSync(abs);
      if (stat.size <= 200000) {
        const content = fs.readFileSync(abs, "utf8");
        insertions += content.split(/\r?\n/).length;
        for (const sp of SECRET_PATTERNS) {
          if (sp.test(content)) {
            blockers.push(`secret_pattern_in_untracked:${uf.path}`);
            break;
          }
        }
      } else {
        warnings.push(`large_untracked_file:${uf.path} (${stat.size} bytes)`);
      }
    } catch {
      warnings.push(`unreadable_untracked_file:${uf.path}`);
    }
  }

  if (files.length === 0) blockers.push("empty_diff_no_changes");
  if (files.length > config.maxFilesChanged) {
    blockers.push(
      `too_many_files_changed:${files.length} (max ${config.maxFilesChanged})`
    );
  }
  const totalLines = insertions + deletions;
  if (totalLines > config.maxDiffLines) {
    blockers.push(
      `diff_too_large:${totalLines}_lines (max ${config.maxDiffLines})`
    );
  }

  let hasTestFile = false;
  let nonTestSourceFiles = 0;
  for (const f of files) {
    const norm = f.path.replace(/\\/g, "/");
    if (PROTECTED_PATH_REGEXES.some((r) => r.test(norm))) {
      blockers.push(`protected_path_modified:${norm}`);
    }
    if (LOCKFILE_REGEXES.some((r) => r.test(norm))) {
      warnings.push(`lockfile_modified:${norm}`);
    }
    if (f.code !== "??") {
      try {
        const abs = path.join(repoDir, f.path);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          const headBuf = execFileSync("git", ["show", `HEAD:${norm}`], {
            cwd: repoDir,
            windowsHide: true,
            maxBuffer: 5 * 1024 * 1024,
            stdio: ["ignore", "pipe", "ignore"],
          });
          const wtBuf = fs.readFileSync(abs);
          const headHasCrlf = headBuf.includes(Buffer.from("\r\n"));
          const wtHasCrlf = wtBuf.includes(Buffer.from("\r\n"));
          if (!headHasCrlf && wtHasCrlf) {
            blockers.push(`eol_mismatch:${norm} (HEAD=LF, worktree=CRLF)`);
          } else if (headHasCrlf && !wtHasCrlf && wtBuf.includes(10)) {
            warnings.push(`eol_mismatch:${norm} (HEAD=CRLF, worktree=LF)`);
          }
        }
      } catch {
        // Newly added/staged file or binary — skip EOL comparison.
      }
    }
    if (
      /(^|\/)(tests?|__tests__|specs?)(\/|$)|_test\.|\.test\.|\.spec\.|^test_/i.test(
        norm
      )
    ) {
      hasTestFile = true;
    } else if (!/\.md$/i.test(norm)) {
      nonTestSourceFiles++;
    }
  }
  if (!hasTestFile && files.length > 0) {
    warnings.push("no_test_file_modified_or_added");
  }
  if (nonTestSourceFiles > 3) {
    warnings.push(`many_source_files_modified:${nonTestSourceFiles}`);
  }

  const diffOut = execFileSync("git", ["diff", "HEAD", "-U0"], {
    cwd: repoDir,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
  });
  let currentFile = "unknown";
  for (const line of diffOut.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice(6);
      continue;
    }
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const added = line.slice(1);
    for (const sp of SECRET_PATTERNS) {
      if (sp.test(added)) {
        blockers.push(`secret_pattern_in_diff:${currentFile}`);
        break;
      }
    }
  }

  const result = {
    pass: blockers.length === 0,
    blockers: [...new Set(blockers)],
    warnings: [...new Set(warnings)],
    stats: {
      filesChanged: files.length,
      insertions,
      deletions,
      totalLines,
      hasTestFile,
      nonTestSourceFiles,
    },
    files,
  };
  console.log(JSON.stringify(result, null, 2));
  if (args.strict && !result.pass) process.exit(2);
}

function cmdMemoryShow(args) {
  const stateDir = args["state-dir"] || DEFAULT_STATE_DIR;
  const memory = loadMemory(stateDir);
  const repo = args.repo ? String(args.repo).toLowerCase() : null;
  const lang = args.language ? String(args.language).toLowerCase() : null;

  if (!repo && !lang) {
    console.log(JSON.stringify(memory, null, 2));
    return;
  }

  const relevantLessons = memory.lessons.filter((l) => {
    if (l.scope === "global") return true;
    if (repo && l.scope === "repo" && String(l.target || "").toLowerCase() === repo) return true;
    if (lang && l.scope === "language" && String(l.target || "").toLowerCase() === lang) return true;
    return false;
  });

  const repoProfile = repo
    ? Object.entries(memory.repoProfiles).find(([k]) => k.toLowerCase() === repo)?.[1] || null
    : null;
  const isAutoBlocked = repo
    ? Boolean(Object.keys(memory.autoBlockedRepos).find((k) => k.toLowerCase() === repo))
    : false;

  console.log(
    JSON.stringify(
      {
        repoProfile,
        isAutoBlocked,
        relevantLessons: relevantLessons.slice(0, 30),
        bucketStats: memory.bucketStats,
      },
      null,
      2
    )
  );
}

function cmdLearn(args) {
  const stateDir = args["state-dir"] || DEFAULT_STATE_DIR;
  const issueKey = String(args.issue || "").trim();
  const outcome = String(args.outcome || "").trim();
  const allowedOutcomes = new Set([
    "pr_merged",
    "pr_closed",
    "pr_opened",
    "skipped",
    "failed",
    "policy_blocked",
  ]);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+$/.test(issueKey)) {
    throw new Error(`Invalid --issue "${issueKey}". Expected owner/repo#123.`);
  }
  if (!allowedOutcomes.has(outcome)) {
    throw new Error(
      `Invalid --outcome "${outcome}". Allowed: ${[...allowedOutcomes].join(", ")}`
    );
  }

  const { memoryPath } = getPaths(stateDir);
  const memory = loadMemory(stateDir);
  const ownerRepo = issueKey.split("#")[0];
  const nowIso = new Date().toISOString();
  const lang = args.language ? String(args.language).toLowerCase().trim() : null;
  const label = args.label ? String(args.label).toLowerCase().trim() : null;
  const testCmd = args["test-cmd"] ? String(args["test-cmd"]).trim() : null;
  const lessonText = args.lesson ? String(args.lesson).trim() : null;
  const category = args.category ? String(args.category).trim() : "general";

  const rp = memory.repoProfiles[ownerRepo] || {
    seen: 0,
    prOpened: 0,
    prMerged: 0,
    prClosed: 0,
    skipped: 0,
    failed: 0,
    policyBlocks: 0,
    trustScore: 50,
    preferredTestCmd: null,
    language: lang,
    lastOutcomeAt: null,
  };
  rp.seen++;
  if (lang) rp.language = lang;
  if (testCmd) rp.preferredTestCmd = testCmd;
  if (outcome === "pr_merged") {
    rp.prMerged++;
    rp.trustScore = Math.min(100, rp.trustScore + 15);
  } else if (outcome === "pr_closed") {
    rp.prClosed++;
    rp.trustScore = Math.max(0, rp.trustScore - 20);
  } else if (outcome === "pr_opened") {
    rp.prOpened++;
    rp.trustScore = Math.min(100, rp.trustScore + 5);
  } else if (outcome === "policy_blocked") {
    rp.policyBlocks++;
    rp.trustScore = 0;
  } else if (outcome === "failed") {
    rp.failed++;
    rp.trustScore = Math.max(0, rp.trustScore - 5);
  } else {
    rp.skipped++;
  }
  rp.lastOutcomeAt = nowIso;
  memory.repoProfiles[ownerRepo] = rp;

  let autoBlockedReason = null;
  if (outcome === "policy_blocked") {
    autoBlockedReason = lessonText || "Repository policy blocks automated/AI/unsolicited PRs.";
  } else if (rp.prClosed >= 2 && rp.prMerged === 0) {
    autoBlockedReason = `Auto-blocked after ${rp.prClosed} unmerged Draft PRs.`;
  }
  if (autoBlockedReason) {
    memory.autoBlockedRepos[ownerRepo] = {
      reason: autoBlockedReason,
      blockedAt: nowIso,
    };
  }

  if (lang || label) {
    const bKey = `${lang || "any"}|${label || "any"}`;
    const bs = memory.bucketStats[bKey] || {
      attempts: 0,
      prOpened: 0,
      prMerged: 0,
      prClosed: 0,
      skipped: 0,
      failed: 0,
      policyBlocks: 0,
      score: 0.5,
    };
    bs.attempts++;
    if (outcome === "pr_merged") bs.prMerged++;
    else if (outcome === "pr_closed") bs.prClosed++;
    else if (outcome === "pr_opened") bs.prOpened++;
    else if (outcome === "policy_blocked") bs.policyBlocks++;
    else if (outcome === "failed") bs.failed++;
    else bs.skipped++;
    bs.score = computeBucketScore(bs);
    memory.bucketStats[bKey] = bs;
  }

  if (lessonText) {
    const scope =
      args.scope && ["global", "language", "repo"].includes(String(args.scope))
        ? String(args.scope)
        : category === "policy"
          ? "repo"
          : lang && category === "testing"
            ? "language"
            : "repo";
    const target = scope === "repo" ? ownerRepo : scope === "language" ? lang || "any" : "all";
    const norm = lessonText.toLowerCase();
    const existing = memory.lessons.find(
      (l) => l.scope === scope && l.target === target && l.lesson.toLowerCase() === norm
    );
    if (existing) {
      existing.hits = (existing.hits || 1) + 1;
      existing.updatedAt = nowIso;
    } else {
      memory.lessons.unshift({
        id: `LES-${Date.now().toString(36)}`,
        scope,
        target,
        category,
        outcome,
        lesson: lessonText.slice(0, 400),
        sourceIssue: issueKey,
        hits: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      if (memory.lessons.length > 200) {
        memory.lessons.length = 200;
      }
    }
  }

  memory.updatedAt = nowIso;
  writeJsonAtomic(memoryPath, memory);
  console.log(
    JSON.stringify(
      {
        ok: true,
        issue: issueKey,
        outcome,
        repoProfile: rp,
        autoBlocked: Boolean(autoBlockedReason),
        autoBlockedReason,
      },
      null,
      2
    )
  );
}

function cmdAutoTune(args) {
  const stateDir = args["state-dir"] || DEFAULT_STATE_DIR;
  const dryRun = Boolean(args["dry-run"]);
  const { configPath, memoryPath } = getPaths(stateDir);
  const config = loadConfig(stateDir);
  const memory = loadMemory(stateDir);

  let prMerged = 0;
  let prClosed = 0;
  for (const rp of Object.values(memory.repoProfiles)) {
    prMerged += rp.prMerged || 0;
    prClosed += rp.prClosed || 0;
  }
  const resolved = prMerged + prClosed;
  const mergeRate = resolved > 0 ? prMerged / resolved : null;
  const changes = [];
  const nextConfig = { ...config };
  const clamp = (val, [min, max]) => Math.max(min, Math.min(max, val));

  if (resolved >= 3) {
    if (mergeRate < 0.5) {
      const oldS2 = config.stage2MinConfidence;
      const newS2 = clamp(oldS2 + 2, SAFETY_FLOORS.stage2MinConfidence);
      if (newS2 !== oldS2) {
        nextConfig.stage2MinConfidence = newS2;
        changes.push({
          field: "stage2MinConfidence",
          before: oldS2,
          after: newS2,
          reason: `Low merge rate (${prMerged}/${resolved} = ${Math.round(mergeRate * 100)}%) — raising quality bar.`,
        });
      }
      const oldS1 = config.stage1MinConfidence;
      const newS1 = clamp(oldS1 + 2, SAFETY_FLOORS.stage1MinConfidence);
      if (newS1 !== oldS1) {
        nextConfig.stage1MinConfidence = newS1;
        changes.push({
          field: "stage1MinConfidence",
          before: oldS1,
          after: newS1,
          reason: `Low merge rate (${prMerged}/${resolved}) — being more selective at triage.`,
        });
      }
    } else if (mergeRate >= 0.85 && resolved >= 5) {
      const oldS2 = config.stage2MinConfidence;
      const newS2 = clamp(oldS2 - 1, SAFETY_FLOORS.stage2MinConfidence);
      if (newS2 !== oldS2) {
        nextConfig.stage2MinConfidence = newS2;
        changes.push({
          field: "stage2MinConfidence",
          before: oldS2,
          after: newS2,
          reason: `Strong merge rate (${prMerged}/${resolved} = ${Math.round(mergeRate * 100)}%) — relaxing within immutable safety floor (>=${SAFETY_FLOORS.stage2MinConfidence[0]}).`,
        });
      }
    }
  }

  const nowIso = new Date().toISOString();
  const record = {
    at: nowIso,
    dryRun,
    resolvedPrs: resolved,
    prMerged,
    prClosed,
    mergeRate: mergeRate !== null ? Number(mergeRate.toFixed(3)) : null,
    changes,
    note:
      resolved < 3
        ? `Insufficient resolved PR outcomes (${resolved}/3 minimum) — keeping thresholds unchanged.`
        : changes.length === 0
          ? "Thresholds already optimal within safety floors."
          : `Applied ${changes.length} bounded tuning adjustment(s).`,
  };

  if (!dryRun) {
    if (changes.length > 0) writeJsonAtomic(configPath, nextConfig);
    memory.tuningHistory.unshift(record);
    if (memory.tuningHistory.length > 50) memory.tuningHistory.length = 50;
    memory.updatedAt = nowIso;
    writeJsonAtomic(memoryPath, memory);
  }

  console.log(JSON.stringify({ ok: true, safetyFloors: SAFETY_FLOORS, ...record }, null, 2));
}

function cmdProposeUpgrade(args) {
  const stateDir = args["state-dir"] || DEFAULT_STATE_DIR;
  const title = String(args.title || "").trim();
  const category = String(args.category || "workflow").trim();
  const summary = String(args.summary || "").trim();
  if (!title || !summary) {
    throw new Error("--title and --summary are required.");
  }
  const { memoryPath, upgradesDir } = getPaths(stateDir);
  ensureDir(upgradesDir);
  const memory = loadMemory(stateDir);
  const nowIso = new Date().toISOString();
  const id = `UPG-${nowIso.replace(/[-:TZ.]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
  let patchPreview = null;
  if (args["patch-file"]) {
    const pf = path.resolve(String(args["patch-file"]));
    if (fs.existsSync(pf)) {
      patchPreview = fs.readFileSync(pf, "utf8").slice(0, 20000);
    }
  }
  const proposal = {
    id,
    title: title.slice(0, 140),
    category,
    summary: summary.slice(0, 1000),
    patchPreview,
    status: "pending",
    createdAt: nowIso,
    decidedAt: null,
    note: null,
  };
  writeJsonAtomic(path.join(upgradesDir, `${id}.json`), proposal);
  memory.upgrades.unshift({
    id: proposal.id,
    title: proposal.title,
    category: proposal.category,
    summary: proposal.summary,
    status: "pending",
    createdAt: nowIso,
    decidedAt: null,
    note: null,
  });
  memory.updatedAt = nowIso;
  writeJsonAtomic(memoryPath, memory);
  console.log(JSON.stringify({ ok: true, proposal }, null, 2));
}

function cmdDecideUpgrade(args) {
  const stateDir = args["state-dir"] || DEFAULT_STATE_DIR;
  const id = String(args.id || "").trim();
  const decision = String(args.decision || "").trim();
  if (!id || !["approved", "rejected"].includes(decision)) {
    throw new Error('--id and --decision <approved|rejected> are required.');
  }
  const { memoryPath, upgradesDir } = getPaths(stateDir);
  const memory = loadMemory(stateDir);
  const entry = memory.upgrades.find((u) => u.id === id);
  if (!entry) throw new Error(`Upgrade "${id}" not found.`);
  const nowIso = new Date().toISOString();
  entry.status = decision;
  entry.decidedAt = nowIso;
  entry.note = args.note ? String(args.note).trim() : null;
  memory.updatedAt = nowIso;
  writeJsonAtomic(memoryPath, memory);

  const detailFile = path.join(upgradesDir, `${id}.json`);
  if (/^[A-Za-z0-9_-]+$/.test(id) && fs.existsSync(detailFile)) {
    const detail = readJson(detailFile, {});
    detail.status = decision;
    detail.decidedAt = nowIso;
    detail.note = entry.note;
    writeJsonAtomic(detailFile, detail);
  }
  console.log(JSON.stringify({ ok: true, upgrade: entry }, null, 2));
}

function cmdCleanupWorktrees(args) {
  const stateDir = args["state-dir"] || DEFAULT_STATE_DIR;
  const { worktreesDir } = getPaths(stateDir);
  if (!fs.existsSync(worktreesDir)) {
    console.log(JSON.stringify({ ok: true, removed: [] }, null, 2));
    return;
  }
  const resolvedRoot = path.resolve(worktreesDir);
  const removed = [];
  for (const entry of fs.readdirSync(resolvedRoot)) {
    const target = path.resolve(resolvedRoot, entry);
    if (!target.startsWith(resolvedRoot + path.sep)) continue;
    fs.rmSync(target, { recursive: true, force: true });
    removed.push(entry);
  }
  console.log(JSON.stringify({ ok: true, removed }, null, 2));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  switch (cmd) {
    case "init":
      return cmdInit(args);
    case "status":
      return cmdStatus(args);
    case "check-budget":
      return cmdCheckBudget(args);
    case "check-git-identity":
      return cmdCheckGitIdentity(args);
    case "checkpoint-show":
      return cmdCheckpointShow(args);
    case "checkpoint-save":
      return cmdCheckpointSave(args);
    case "checkpoint-pop":
      return cmdCheckpointPop(args);
    case "checkpoint-clear":
      return cmdCheckpointClear(args);
    case "queries":
      return cmdQueries(args);
    case "filter-search":
      return cmdFilterSearch(args);
    case "score-issue":
      return cmdScoreIssue(args);
    case "scan-policy":
      return cmdScanPolicy(args);
    case "record":
      return cmdRecord(args);
    case "memory-show":
      return cmdMemoryShow(args);
    case "learn":
      return cmdLearn(args);
    case "auto-tune":
      return cmdAutoTune(args);
    case "propose-upgrade":
      return cmdProposeUpgrade(args);
    case "decide-upgrade":
      return cmdDecideUpgrade(args);
    case "audit-diff":
      return cmdAuditDiff(args);
    case "cleanup-worktrees":
      return cmdCleanupWorktrees(args);
    default:
      console.error(
        "Usage: node oss_agent.mjs <init|status|check-budget|check-git-identity|checkpoint-show|checkpoint-save|checkpoint-pop|checkpoint-clear|queries|filter-search|score-issue|scan-policy|record|memory-show|learn|auto-tune|propose-upgrade|decide-upgrade|audit-diff|cleanup-worktrees>"
      );
      process.exit(1);
  }
}

try {
  main();
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
}
