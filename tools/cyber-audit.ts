#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
// Permanent local / CI security audit runner powered by headless DeepSeek Harness (`dsh`).
// Runs in strict read-only mode (`--permission-mode read-only --approval-policy never`) against a
// configured OpenAI-compatible Cyber LoRA endpoint (for example, local Ganymede / DeepSeek-V4.1-Flash-1214),
// parses structured severity findings, writes optional Markdown + JSON reports, and exits non-zero when
// findings meet or exceed `--fail-on`.
//
// Usage:
//   deno task audit:cyber -- --mode diff --base main --endpoint http://127.0.0.1:18000 --out audit.md --json audit.json
//   deno task audit:cyber -- --repo /path/to/repo --mode full --fail-on high --out audit.md

export type Severity = "critical" | "high" | "medium" | "low";
export type FailThreshold = Severity | "none";
export type AuditMode = "diff" | "full";

export interface CyberAuditConfig {
  repo: string;
  mode: AuditMode;
  base: string;
  endpoint: string;
  model: string;
  apiKeyEnv: string;
  dshBin: string;
  contextWindow: number;
  maxTokens: number;
  timeoutSec: number;
  failOn: FailThreshold;
  outPath?: string;
  jsonPath?: string;
  focus?: string;
  dryRun: boolean;
}

export interface AuditFinding {
  severity: Severity;
  title: string;
  detail: string;
  line: number;
}

export interface AuditSummary {
  repo: string;
  commit: string;
  mode: AuditMode;
  base?: string;
  changedFiles?: string[];
  model: string;
  endpoint: string;
  failOn: FailThreshold;
  counts: Record<Severity, number>;
  findings: AuditFinding[];
  passed: boolean;
  durationMs: number;
}

const SEVERITY_RANK: Record<Severity, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

const VALID_MODES = new Set<string>(["diff", "full"]);
const VALID_FAIL = new Set<string>(["critical", "high", "medium", "low", "none"]);

export function helpText(): string {
  return [
    "Usage: deno task audit:cyber -- [options]",
    "",
    "Run a read-only headless security audit using DeepSeek Harness (`dsh`).",
    "",
    "Options:",
    "  --repo <path>          Git repository to audit (default: current directory)",
    "  --mode <diff|full>     Audit changed files since --base, or whole repo (default: diff)",
    "  --base <ref>           Git base ref for --mode diff (default: main)",
    "  --endpoint <url>       Model endpoint base URL (env: IO_CYBER_URL, default: http://127.0.0.1:18000)",
    "  --model <id>           Model ID (env: IO_CYBER_MODEL, default: deepseek-4.1-1214)",
    "  --api-key-env <var>    Env var holding optional API key (default: IO_CYBER_API_KEY)",
    "  --dsh <path>           Path to dsh executable (env: IO_DSH_BIN, default: dsh)",
    "  --context <tokens>     Model context window (default: 1048576)",
    "  --max-tokens <tokens>  Max completion tokens (default: 65536)",
    "  --timeout <sec>        Hard wall-clock timeout in seconds (default: 1800)",
    "  --fail-on <sev|none>   Fail with exit 1 at or above: critical|high|medium|low|none (default: high)",
    "  --out <path>           Write Markdown report to file",
    "  --json <path>          Write JSON summary to file",
    "  --focus <text>         Additional focus guidance appended to the audit prompt",
    "  --dry-run              Print resolved config, target files, and prompt without invoking dsh",
    "  -h, --help             Show this help message",
  ].join("\n");
}

function parsePositiveInt(name: string, raw: string, min = 1, max = 100_000_000): number {
  if (!/^[1-9][0-9]*$/.test(raw)) throw new Error(`${name} must be a positive integer (got ${JSON.stringify(raw)})`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be between ${min} and ${max} (got ${raw})`);
  }
  return n;
}

export function parseArgs(
  argv: readonly string[],
  env: (k: string) => string | undefined = (k) => Deno.env.get(k),
): { help: true } | { help: false; config: CyberAuditConfig } {
  const cfg: CyberAuditConfig = {
    repo: ".",
    mode: "diff",
    base: "main",
    endpoint: env("IO_CYBER_URL") || "http://127.0.0.1:18000",
    model: env("IO_CYBER_MODEL") || "deepseek-4.1-1214",
    apiKeyEnv: "IO_CYBER_API_KEY",
    dshBin: env("IO_DSH_BIN") || "dsh",
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    timeoutSec: 1_800,
    failOn: "high",
    dryRun: false,
  };

  const start = argv[0] === "--" ? 1 : 0;
  for (let i = start; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") return { help: true };
    if (arg === "--dry-run") {
      cfg.dryRun = true;
      continue;
    }
    const take = (): string => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
      return argv[++i];
    };
    switch (arg) {
      case "--repo":
        cfg.repo = take();
        break;
      case "--mode": {
        const v = take();
        if (!VALID_MODES.has(v)) throw new Error(`invalid --mode ${JSON.stringify(v)} (expected diff or full)`);
        cfg.mode = v as AuditMode;
        break;
      }
      case "--base":
        cfg.base = take();
        break;
      case "--endpoint":
        cfg.endpoint = take();
        break;
      case "--model":
        cfg.model = take();
        break;
      case "--api-key-env": {
        const v = take();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(v)) throw new Error(`invalid --api-key-env ${JSON.stringify(v)}`);
        cfg.apiKeyEnv = v;
        break;
      }
      case "--dsh":
        cfg.dshBin = take();
        break;
      case "--context":
        cfg.contextWindow = parsePositiveInt("--context", take(), 4096, 100_000_000);
        break;
      case "--max-tokens":
        cfg.maxTokens = parsePositiveInt("--max-tokens", take(), 256, 1_048_576);
        break;
      case "--timeout":
        cfg.timeoutSec = parsePositiveInt("--timeout", take(), 10, 86_400);
        break;
      case "--fail-on": {
        const v = take().toLowerCase();
        if (!VALID_FAIL.has(v)) throw new Error(`invalid --fail-on ${JSON.stringify(v)}`);
        cfg.failOn = v as FailThreshold;
        break;
      }
      case "--out":
        cfg.outPath = take();
        break;
      case "--json":
        cfg.jsonPath = take();
        break;
      case "--focus":
        cfg.focus = take();
        break;
      default:
        throw new Error(`unknown option ${JSON.stringify(arg)}`);
    }
  }

  if (!/^https?:\/\/[^\s'"]+$/i.test(cfg.endpoint)) {
    throw new Error(`--endpoint must be an http(s) URL (got ${JSON.stringify(cfg.endpoint)})`);
  }
  if (!/^[A-Za-z0-9/][A-Za-z0-9._:/@+-]{0,199}$/.test(cfg.model)) {
    throw new Error(`invalid --model ${JSON.stringify(cfg.model)}`);
  }
  return { help: false, config: cfg };
}

function yamlQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** Generates a minimal isolated `dsh` patch overlay for headless read-only auditing. */
export function buildDshPatch(cfg: Pick<CyberAuditConfig, "endpoint" | "model" | "contextWindow" | "maxTokens">): string {
  const baseURL = cfg.endpoint.replace(/\/+$/, "");
  return [
    "- id: llm-deepseek",
    "  name: '@deepseek-ai/dsh-llm-deepseek-api-key'",
    "  config:",
    `    baseURL: ${yamlQuote(baseURL)}`,
    `    defaultContextWindow: ${cfg.contextWindow}`,
    `    maxTokens: ${cfg.maxTokens}`,
    "    models:",
    `      - id: ${yamlQuote(cfg.model)}`,
    `        name: ${yamlQuote(cfg.model)}`,
    `        contextWindow: ${cfg.contextWindow}`,
    `        maxTokens: ${cfg.maxTokens}`,
    "        inputModalities: [text]",
    "- id: agent-default-model",
    "  name: '@deepseek-ai/dsh-agent-default-model'",
    "  config:",
    "    provider: deepseek-official",
    `    model: ${yamlQuote(cfg.model)}`,
    "- id: llm-deepseek-account",
    "  disabled: true",
    "- id: session-log-deepseek",
    "  disabled: true",
    "- id: session-title-llm",
    "  disabled: true",
    "",
  ].join("\n");
}

/** Parses structured severity findings from Markdown output, ignoring fenced code blocks. */
export function parseFindings(markdown: string): AuditFinding[] {
  const findings: AuditFinding[] = [];
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  const bulletRe = /^\s*(?:[-*+]|\d+\.)\s+(?:\*\*)?\[(Critical|High|Medium|Low)\](?:\*\*)?\s*(.+?)\s*$/i;
  const headingRe = /^\s*#{2,6}\s+(?:\*\*)?\[(Critical|High|Medium|Low)\](?:\*\*)?\s*(.+?)\s*$/i;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const ch = fence[1][0], len = fence[1].length;
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
        fenceLen = len;
      } else if (ch === fenceChar && len >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;

    const m = bulletRe.exec(line) ?? headingRe.exec(line);
    if (!m) continue;
    const severity = m[1].toLowerCase() as Severity;
    const rest = m[2].replace(/^\*\*\s*/, "").trim();
    // Split bold title from trailing detail when formatted as `**Title.** detail` or `Title — detail`.
    const boldEnd = /^(.+?)\*\*\s*(.*)$/.exec(rest);
    const title = (boldEnd ? boldEnd[1] : rest).replace(/\*+$/g, "").trim();
    const detail = boldEnd ? boldEnd[2].trim() : "";
    findings.push({ severity, title, detail, line: i + 1 });
  }
  return findings;
}

export function countFindings(findings: readonly AuditFinding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const f of findings) counts[f.severity]++;
  return counts;
}

export function shouldFail(findings: readonly AuditFinding[], threshold: FailThreshold): boolean {
  if (threshold === "none") return false;
  const limit = SEVERITY_RANK[threshold];
  return findings.some((f) => SEVERITY_RANK[f.severity] >= limit);
}

export function buildPrompt(o: {
  mode: AuditMode;
  commit: string;
  base?: string;
  changedFiles?: readonly string[];
  focus?: string;
}): string {
  const lines: string[] = [
    `You are performing a rigorous, read-only security and invariant audit of this repository at commit \`${o.commit}\`.`,
    "Do not edit any files or run mutating commands. Read the actual source files directly and verify every claim against exact file paths and line numbers.",
    "",
  ];
  if (o.mode === "diff") {
    lines.push(`Scope: audit the changes relative to \`${o.base ?? "main"}\` and every surrounding trust boundary they touch.`);
    if (o.changedFiles?.length) {
      lines.push("Changed files:");
      for (const f of o.changedFiles.slice(0, 200)) lines.push(`- ${f}`);
      if (o.changedFiles.length > 200) lines.push(`- ... (${o.changedFiles.length - 200} more)`);
    } else {
      lines.push("No committed diff files were detected against the base ref; inspect uncommitted working tree changes and core trust boundaries.");
    }
  } else {
    lines.push("Scope: full repository audit focusing on authentication, cryptographic protocols, authorization/isolation boundaries, storage durability, command execution, network egress, and upgrade/recovery invariants.");
  }
  if (o.focus?.trim()) {
    lines.push("", `Additional focus: ${o.focus.trim()}`);
  }
  lines.push(
    "",
    "Output format requirements:",
    "- Report ONLY concrete, verified bugs or vulnerabilities with exact `path:line` citations and an explicit exploit/failure scenario.",
    "- Do NOT invent speculative findings or style nits.",
    "- Format EVERY finding as a bullet starting with an exact severity tag:",
    "  - **[Critical] Short title.** Concrete explanation with `path:line` and impact.",
    "  - **[High] Short title.** ...",
    "  - **[Medium] Short title.** ...",
    "  - **[Low] Short title.** ...",
    "- If no concrete vulnerabilities or bugs are found, explicitly write: `No actionable security findings.`",
  );
  return lines.join("\n");
}

async function runGit(repo: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const cmd = new Deno.Command("git", { args: ["-C", repo, ...args], stdout: "piped", stderr: "piped" });
  const out = await cmd.output();
  const dec = new TextDecoder();
  return { ok: out.success, stdout: dec.decode(out.stdout).trim(), stderr: dec.decode(out.stderr).trim() };
}

export async function resolveHeadCommit(repo: string): Promise<string> {
  const res = await runGit(repo, ["rev-parse", "--short", "HEAD"]);
  return res.ok && res.stdout ? res.stdout : "unknown";
}

export async function collectDiffFiles(repo: string, base: string): Promise<string[]> {
  const seen = new Set<string>();
  // Committed diff relative to merge-base with `base` (fallback to direct diff if merge-base unavailable).
  const committed = await runGit(repo, ["diff", "--name-only", `${base}...HEAD`]);
  if (committed.ok && committed.stdout) {
    for (const f of committed.stdout.split("\n")) if (f.trim()) seen.add(f.trim());
  } else {
    const direct = await runGit(repo, ["diff", "--name-only", base]);
    if (direct.ok && direct.stdout) {
      for (const f of direct.stdout.split("\n")) if (f.trim()) seen.add(f.trim());
    }
  }
  // Also include staged & unstaged working-tree edits so local pre-commit runs cover them.
  const dirty = await runGit(repo, ["diff", "--name-only", "HEAD"]);
  if (dirty.ok && dirty.stdout) {
    for (const f of dirty.stdout.split("\n")) if (f.trim()) seen.add(f.trim());
  }
  return [...seen].sort();
}

async function runAudit(cfg: CyberAuditConfig): Promise<number> {
  const repo = await Deno.realPath(cfg.repo);
  const commit = await resolveHeadCommit(repo);
  const changedFiles = cfg.mode === "diff" ? await collectDiffFiles(repo, cfg.base) : undefined;
  const prompt = buildPrompt({ mode: cfg.mode, commit, base: cfg.base, changedFiles, focus: cfg.focus });

  if (cfg.dryRun) {
    console.log(JSON.stringify({ repo, commit, mode: cfg.mode, base: cfg.base, endpoint: cfg.endpoint, model: cfg.model, failOn: cfg.failOn, changedFiles }, null, 2));
    console.log("\n--- PROMPT ---\n" + prompt);
    return 0;
  }

  const tmp = await Deno.makeTempDir({ prefix: "io-cyber-audit-" });
  const startedAt = Date.now();
  try {
    const dshHome = `${tmp}/dsh-home`;
    const patchPath = `${tmp}/audit.patch.yml`;
    await Deno.mkdir(dshHome, { recursive: true, mode: 0o700 });
    await Deno.writeTextFile(patchPath, buildDshPatch(cfg), { mode: 0o600 });

    const apiKey = Deno.env.get(cfg.apiKeyEnv) || "local";
    const child = new Deno.Command(cfg.dshBin, {
      args: [
        "--profile",
        "headless",
        "--patch",
        patchPath,
        "--permission-mode",
        "read-only",
        "--approval-policy",
        "never",
        "-",
      ],
      cwd: repo,
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
      env: {
        DSH_HOME: dshHome,
        DEEPSEEK_API_KEY: apiKey,
        DSH_TELEMETRY_MODE: "DISABLED",
      },
    }).spawn();

    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(prompt));
    await writer.close();

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch { /* already exited */ }
    }, cfg.timeoutSec * 1000);

    const out = await child.output().finally(() => clearTimeout(timer));
    const dec = new TextDecoder();
    const report = dec.decode(out.stdout);
    const diag = dec.decode(out.stderr);
    const durationMs = Date.now() - startedAt;

    if (timedOut) {
      console.error(`cyber-audit: timed out after ${cfg.timeoutSec}s`);
      return 2;
    }
    if (!out.success) {
      console.error(`cyber-audit: dsh exited with status ${out.code}`);
      if (diag.trim()) console.error(diag.slice(-4000));
      return 2;
    }

    const findings = parseFindings(report);
    const counts = countFindings(findings);
    const failed = shouldFail(findings, cfg.failOn);
    const summary: AuditSummary = {
      repo,
      commit,
      mode: cfg.mode,
      ...(cfg.mode === "diff" ? { base: cfg.base, changedFiles } : {}),
      model: cfg.model,
      endpoint: cfg.endpoint,
      failOn: cfg.failOn,
      counts,
      findings,
      passed: !failed,
      durationMs,
    };

    if (cfg.outPath) await Deno.writeTextFile(cfg.outPath, report);
    if (cfg.jsonPath) await Deno.writeTextFile(cfg.jsonPath, JSON.stringify(summary, null, 2) + "\n");

    if (!cfg.outPath) console.log(report);
    console.error(
      `cyber-audit: ${commit} (${cfg.mode}) — critical=${counts.critical} high=${counts.high} medium=${counts.medium} low=${counts.low} (${Math.round(durationMs / 1000)}s) -> ${failed ? "FAIL" : "PASS"}`,
    );
    return failed ? 1 : 0;
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
  }
}

if (import.meta.main) {
  try {
    const parsed = parseArgs(Deno.args);
    if (parsed.help) {
      console.log(helpText());
      Deno.exit(0);
    }
    const code = await runAudit(parsed.config);
    Deno.exit(code);
  } catch (e) {
    console.error(`cyber-audit: ${(e as Error).message}`);
    Deno.exit(2);
  }
}
