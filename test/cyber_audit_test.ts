import { assert, assertEquals } from "./assert.ts";
import {
  buildDshPatch,
  buildPrompt,
  collectDiffFiles,
  countFindings,
  parseArgs,
  parseFindings,
  shouldFail,
} from "../tools/cyber-audit.ts";

Deno.test("cyber-audit: parses CLI flags, env defaults, and rejects malformed inputs", () => {
  const env = (k: string) => ({ IO_CYBER_URL: "http://10.0.0.5:18000", IO_CYBER_MODEL: "ds-cyber-1m", IO_DSH_BIN: "/opt/dsh" }[k]);
  const def = parseArgs([], env);
  assert(!def.help);
  assertEquals(def.config.endpoint, "http://10.0.0.5:18000");
  assertEquals(def.config.model, "ds-cyber-1m");
  assertEquals(def.config.dshBin, "/opt/dsh");
  assertEquals(def.config.mode, "diff");
  assertEquals(def.config.failOn, "high");

  const custom = parseArgs([
    "--repo",
    "/tmp/repo",
    "--mode",
    "full",
    "--endpoint",
    "https://cyber.local/v1",
    "--model",
    "deepseek-4.1-1214",
    "--fail-on",
    "medium",
    "--timeout",
    "900",
    "--out",
    "report.md",
    "--json",
    "report.json",
    "--focus",
    "auth and storage",
    "--dry-run",
  ], env);
  assert(!custom.help);
  assertEquals(custom.config.mode, "full");
  assertEquals(custom.config.failOn, "medium");
  assertEquals(custom.config.timeoutSec, 900);
  assertEquals(custom.config.outPath, "report.md");
  assertEquals(custom.config.jsonPath, "report.json");
  assertEquals(custom.config.focus, "auth and storage");
  assertEquals(custom.config.dryRun, true);

  assert(parseArgs(["--help"], env).help);
  const withDashDash = parseArgs(["--", "--dry-run", "--mode", "full"], env);
  assert(!withDashDash.help);
  assertEquals(withDashDash.config.dryRun, true);
  assertEquals(withDashDash.config.mode, "full");

  const badCases = [
    ["--mode", "invalid"],
    ["--fail-on", "severe"],
    ["--endpoint", "ftp://bad"],
    ["--timeout", "0"],
    ["--api-key-env", "BAD-NAME"],
    ["--unknown-flag"],
    ["--repo"],
  ];
  for (const argv of badCases) {
    let threw = false;
    try {
      parseArgs(argv, env);
    } catch {
      threw = true;
    }
    assert(threw, `expected parseArgs to reject ${JSON.stringify(argv)}`);
  }
});

Deno.test("cyber-audit: parses severity findings accurately while ignoring fenced code blocks", () => {
  const report = [
    "# Security Audit",
    "",
    "- **[Critical] Auth bypass in gate.** `src/box/gate.ts:42` allows unsigned frame.",
    "- **[High] Path traversal on upload.** `src/inside/files.ts:91` accepts `..`.",
    "### [Medium] Stale timeout on retry",
    "1. [Low] Redundant log noise in `src/main.ts:10`.",
    "",
    "```markdown",
    "- **[Critical] Example finding inside code fence must be ignored.**",
    "```",
    "",
    "~~~text",
    "- [High] Tilde fenced example must also be ignored.",
    "~~~",
  ].join("\n");

  const findings = parseFindings(report);
  assertEquals(findings.length, 4);
  assertEquals(findings.map((f) => f.severity), ["critical", "high", "medium", "low"]);
  assertEquals(findings[0].title, "Auth bypass in gate.");
  assertEquals(findings[0].detail, "`src/box/gate.ts:42` allows unsigned frame.");
  assertEquals(countFindings(findings), { critical: 1, high: 1, medium: 1, low: 1 });

  assertEquals(shouldFail(findings, "critical"), true);
  assertEquals(shouldFail(findings, "none"), false);
  const medOnly = findings.filter((f) => f.severity === "medium" || f.severity === "low");
  assertEquals(shouldFail(medOnly, "high"), false);
  assertEquals(shouldFail(medOnly, "medium"), true);
});

Deno.test("cyber-audit: builds isolated dsh patch YAML and mode-specific prompts", () => {
  const yaml = buildDshPatch({
    endpoint: "http://127.0.0.1:18000/",
    model: "deepseek-4.1-1214",
    contextWindow: 1_048_576,
    maxTokens: 65_536,
  });
  assert(yaml.includes("baseURL: 'http://127.0.0.1:18000'"));
  assert(yaml.includes("defaultContextWindow: 1048576"));
  assert(yaml.includes("id: llm-deepseek-account\n  disabled: true"));

  const diffPrompt = buildPrompt({
    mode: "diff",
    commit: "abc1234",
    base: "main",
    changedFiles: ["src/core/client.ts", "src/exec/vault.ts"],
    focus: "crypto invariants",
  });
  assert(diffPrompt.includes("`abc1234`"));
  assert(diffPrompt.includes("- src/core/client.ts"));
  assert(diffPrompt.includes("crypto invariants"));

  const fullPrompt = buildPrompt({ mode: "full", commit: "deadbeef" });
  assert(fullPrompt.includes("full repository audit"));
});

Deno.test("cyber-audit: collectDiffFiles discovers committed and uncommitted changes in a git repo", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-cyber-git-" });
  const git = async (...args: string[]) => {
    const out = await new Deno.Command("git", {
      args: ["-C", dir, ...args],
      env: {
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert(out.success, `git ${args.join(" ")} failed`);
  };
  try {
    await git("init", "-b", "main");
    await Deno.writeTextFile(`${dir}/a.txt`, "one\n");
    await Deno.writeTextFile(`${dir}/b.txt`, "two\n");
    await git("add", "a.txt", "b.txt");
    await git("commit", "-m", "initial");

    await git("checkout", "-b", "feature");
    await Deno.writeTextFile(`${dir}/a.txt`, "changed\n");
    await git("add", "a.txt");
    await git("commit", "-m", "change a");
    await Deno.writeTextFile(`${dir}/b.txt`, "dirty\n");

    const files = await collectDiffFiles(dir, "main");
    assertEquals(files, ["a.txt", "b.txt"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
