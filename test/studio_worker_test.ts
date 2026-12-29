import { assert, assertEquals } from "./assert.ts";
import { native, targets } from "../harness/locked/setup.ts";
import { recipeFiles } from "../src/door/recipe.ts";
import { modelLines, own, runTask } from "../src/inside/agent.ts";

const checkAgent = new URL("../harness/fixtures/check-agent.sh", import.meta.url);

Deno.test("studio: a managed seat gets Gateway aliases without interpreting its CLI arguments", async () => {
  const script = new URL("../harness/agents/managed.sh", import.meta.url);
  const command = new Deno.Command("/bin/sh", {
    args: [decodeURIComponent(script.pathname), "/bin/sh", decodeURIComponent(checkAgent.pathname), "managed seat", "--literal=$HOME"],
    clearEnv: true, env: { IO_MODEL_URL: "http://gateway.invalid/v1", IO_MODEL_KEY: "worker-token" },
  });
  const out = await command.output();
  assert(out.success, new TextDecoder().decode(out.stderr));
  // L1 + L2 regression: missing /v1 is appended, and leading NAME=value args are never swallowed by env
  const checkBase = await new Deno.Command("/bin/sh", {
    args: [decodeURIComponent(script.pathname), "/bin/sh", decodeURIComponent(checkAgent.pathname), "managed-v1-arg", "FOO=bar"],
    clearEnv: true, env: { IO_MODEL_URL: "http://gateway.invalid", IO_MODEL_KEY: "worker-token" },
  }).output();
  assert(checkBase.success, new TextDecoder().decode(checkBase.stderr));
  const checkEnvArg = await new Deno.Command("/bin/sh", {
    args: [decodeURIComponent(script.pathname), "/bin/sh", "-c", 'printf "%s" "$1"', "sh", "FOO=bar"],
    clearEnv: true, env: { IO_MODEL_URL: "http://gateway.invalid", IO_MODEL_KEY: "worker-token" },
  }).output();
  assert(checkEnvArg.success, new TextDecoder().decode(checkEnvArg.stderr));
  assertEquals(new TextDecoder().decode(checkEnvArg.stdout), "FOO=bar");
});

async function worker(dir: string) {
  const opt = dir + "/opt", home = dir + "/sub01", cwd = home + "/work";
  await Deno.mkdir(opt);
  await Deno.mkdir(cwd, { recursive: true });
  await Deno.symlink(Deno.execPath(), opt + "/deno");
  await Deno.copyFile(new URL("../harness/dsh-acp.sh", import.meta.url), opt + "/worker.sh");
  const env = own(home, "sub01", {
    IO_TIER: "2", IO_OPT: opt, IO_BARE_METAL: "1",
    IO_MODEL_URL: "http://gateway.invalid/v1", IO_MODEL_KEY: "worker-token",
  });
  const command = ["/bin/sh", opt + "/worker.sh", "--worker"];
  const reject = async (values: Record<string, string>, message: string) => {
    const r = await new Deno.Command(command[0], {
      args: command.slice(1), cwd, clearEnv: true, env: { ...env, ...values },
    }).output();
    const error = new TextDecoder().decode(r.stderr);
    assert(!r.success && error.includes(message) && !error.includes("worker-token"), error);
    assertEquals(r.stdout.length, 0);
  };
  return { opt, home, cwd, command, env, reject };
}

Deno.test("studio: a fresh worker starts stdio ACP in its task directory with only its own managed model", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const { opt, home, cwd, command, env, reject } = await worker(dir);
    await reject({ IO_MODEL_KEY: "" }, "Gateway token");
    await reject({ IO_MODEL_URL: "" }, "Gateway address");

    // The bootstrap stands in for an already verified runtime. No downloads or live models.
    await Deno.writeTextFile(opt + "/harness-setup.ts", 'console.log(Deno.args[0] + "/runtime");');
    const model = modelLines({ id: "served", window: 32000, images: true });
    await Deno.writeTextFile(opt + "/agent.ts", `console.log(${JSON.stringify(model)});`);
    await Deno.copyFile(new URL("./fixtures/agents/acp.ts", import.meta.url), opt + "/fixture.ts");
    await Deno.copyFile(checkAgent, opt + "/check-agent.sh");
    await Deno.mkdir(home + "/runtime/node/bin", { recursive: true });
    await Deno.writeTextFile(home + "/runtime/node/bin/node", `#!/bin/sh
set -eu
test "$#" = 4
test "$1" = --no-global-search-paths
test "$2" = "$HOME/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js"
test "$3" = --profile
test "$4" = acp
/bin/sh "$IO_OPT/check-agent.sh" worker
test -z "\${IO_BOX:-}\${IO_TOKEN:-}\${IO_DELEGATE_TOKEN:-}\${IO_DELEGATE_SOCK:-}\${NODE_OPTIONS:-}"
export DENO_DIR="$HOME/.cache/io-deno" DENO_NO_UPDATE_CHECK=1
exec "$IO_OPT/deno" run --quiet --no-config --allow-env=USER --allow-write="$HOME/work" "$IO_OPT/fixture.ts"
`, { mode: 0o700 });
    const run = async (model?: string) => {
      const transcript: string[] = [];
      const result = await runTask({
        way: { protocol: "acp", command }, task: "test", cwd,
        env: {
          ...env, IO_MODEL_NAME: model ?? "", IO_BOX: "host", IO_TOKEN: "private", NODE_OPTIONS: "bad",
          IO_DELEGATE_TOKEN: "private", IO_DELEGATE_SOCK: "private",
        },
        stop: AbortSignal.timeout(10_000), transcript: { line: (text) => void transcript.push(text) },
        told: () => {}, keep: () => {},
      });
      assertEquals(result.answer, "I am sub01, on: test", transcript.join("\n"));
      assertEquals(result.how, "done");
      assertEquals(await Deno.readTextFile(cwd + "/note.txt"), "sub01\n");
      const sent = transcript.flatMap((t) => t.startsWith("{") ? JSON.parse(t).sent ?? [] : []);
      assertEquals(sent[1].params, { cwd, mcpServers: [] });
      const profile = await Deno.readTextFile(home + "/.dsh/cordis.patch.yml");
      assert(!profile.includes("worker-token") && !profile.includes("private"));
      assert(profile.includes("model: " + JSON.stringify(model || "served")));
      return profile;
    };
    const trial = await run();
    assert(trial.includes("contextWindow: 32000") && trial.includes("inputModalities: [text, image]"));
    assert(trial.includes("auto: true\n    thresholdRatio: 0.625\n    headroomTokens: 4000\n    maxTokens: 4000"));
    assertEquals(await run("served"), trial);
    const manual = await run('org/other"\\test');
    assert(!manual.includes("served") && !manual.includes("32000") && !manual.includes("compaction-basic") && manual.includes("inputModalities: [text]"));
    await Deno.writeTextFile(opt + "/agent.ts", "Deno.exit(1);");
    await run("unlisted");
    await reject({}, "No valid model");
    await reject({ IO_MODEL_NAME: "line\nbreak" }, "No valid model");
    await reject({ IO_MODEL_NAME: "x".repeat(201) }, "too long");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("studio: worker bootstrap rejects a corrupt per-user runtime before launching anything", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const { opt, home, reject } = await worker(dir);
    for (const [name, file] of Object.entries(recipeFiles())) await Deno.copyFile(file, opt + "/" + name);
    await Deno.mkdir(home + "/.io-harness-" + targets[native()][1]);
    await reject({}, "Harness integrity check failed");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
