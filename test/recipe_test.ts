// A harness's recipe as Io takes it (src/door/recipe.ts, SPEC §14): a regular file, read once through one descriptor,
// of at most 256 KiB, its protocol from those bytes. What the two dsh recipes write in their agent's home (SPEC
// §13): its memory, never written over, Io's words beside it, and the model's entry. And the model every harness's
// recipe sizes its program by (src/inside/agent.ts `model`, SPEC §13): what servers say of the model they serve, and
// what each recipe makes of it. (The agents beside the person's own come with no recipe of Io's: test/agent_test.ts.)
import { assert, assertEquals } from "./assert.ts";
import { readRecipe, RECIPE_MOST } from "../src/door/recipe.ts";
import { addressesOf, modelAt, modelLines, sized } from "../src/inside/agent.ts";
import { DESKTOP_WAIT } from "../src/inside/desktop.ts";
import { ACP_TOOL_DEADLINE } from "../src/box/acp.ts";

/** What Io's words written by the dsh recipe may measure, in bytes (SPEC §13): on a model of the person's own, and on the trial. */
const WORDS = { own: 2_950, trial: 3_400 };

const recipe = (path: string) => new URL(`../${path.includes("/") ? path : `harness/${path}`}`, import.meta.url).pathname;

/**
 * Runs a recipe as the door does (`sh <recipe>`, with nothing of this environment but what a recipe is given), in a
 * home of its own with a stand-in for the verified runtime, up to where it would start its program:
 * what it wrote in that home is what is looked at. Io's programs in the machine (`/opt/io/…`) are the runtime this
 * runs on and Io's runner (`src/inside/agent.ts`), in a folder of the test's own in their place.
 */
async function runIn(home: string, name: string, env: Record<string, string> = {}): Promise<void> {
  const stub = async (path: string, text: string) => {
    await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(path, `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  };
  for (const bin of ["awk", "mkdir", "sed", "cat", "dsh"]) await stub(`${home}/.npm-global/bin/${bin}`, 'touch "$HOME/wrong-path"; exit 1');
  await stub(`${home}/runtime/node/bin/node`, 'echo "$@" > "$HOME/launch"');
  await Deno.mkdir(`${home}/runtime/node_modules/@deepseek-ai/dsh-web-app/presets`, { recursive: true });
  await Deno.writeTextFile(`${home}/runtime/node_modules/@deepseek-ai/dsh-web-app/presets/minimal.patch.yml`, "# preset\n");
  const opt = `${home}.opt`;
  await Deno.mkdir(opt, { recursive: true });
  await Deno.writeTextFile(`${opt}/harness-setup.ts`, 'console.log(Deno.args[0] + "/runtime");');
  // (the runtime, noting which cache each run of it was given)
  await stub(`${opt}/deno`, `echo "\${DENO_DIR:-}" >> '${opt}/deno.dirs'\nexec '${Deno.execPath()}' "$@"`);
  for (const file of ["agent.ts", "env.ts", "lines.ts"]) await Deno.symlink(new URL(`../src/inside/${file}`, import.meta.url).pathname, `${opt}/${file}`).catch(() => {});
  // The ACP bridge starts a long-lived service in production. Capture its argv here.
  await Deno.writeTextFile(`${opt}/acp.ts`, 'if (!Deno.args.includes(Deno.env.get("HOME") + "/runtime/node/bin/node")) Deno.exit(2);');
  await Deno.writeTextFile(`${opt}/recipe.sh`, (await Deno.readTextFile(recipe(name))).replaceAll("/opt/io/", `${opt}/`));
  const ran = await new Deno.Command("/bin/sh", {
    args: [`${opt}/recipe.sh`],
    cwd: home,
    clearEnv: true,
    env: { HOME: home, IO_WORK: home, SANDBOX_IP: "10.0.2.100", IO_BOX: "/run/io/host.sock", IO_TOKEN: "t", IO_AGENT: "lead", IO_NAME: "Cora", ...env },
    stdin: "null",
    stdout: "null",
    stderr: "piped",
  }).output();
  assert(ran.success, new TextDecoder().decode(ran.stderr));
  assert(!await Deno.stat(home + "/wrong-path").catch(() => null));
  if (name === "dsh.sh") {
    const launch = await Deno.readTextFile(home + "/launch");
    assert(launch.startsWith(`--no-global-search-paths ${home}/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js web `));
    assert(launch.includes("--host 10.0.2.100 --port 0"), launch);
  }
}

/**
 * A model's server for a test, on this computer's loopback: what it answers at each path (the address's list of
 * models, and a server's own words), and what it was asked, with the key it was asked with.
 */
function serving(answers: Record<string, unknown>, body = (path: string) => JSON.stringify(answers[path])) {
  const asked: { path: string; auth: string | null }[] = [];
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (req) => {
    const path = new URL(req.url).pathname;
    asked.push({ path, auth: req.headers.get("authorization") });
    return path in answers ? new Response(body(path), { headers: { "content-type": "application/json" } }) : new Response("no", { status: 404 });
  });
  return { url: `http://127.0.0.1:${server.addr.port}`, asked, close: () => server.shutdown() };
}

// Io's words as every recipe before this one wrote them over ~/.dsh/AGENTS.md: their heading, …, their last line.
const OLD_WORDS = "# You, in Io\n\nYour name is Cora. You are the person's agent in Io.\n\n- Their projects live in /work.\n" +
  "- Keep your messages short and plain. Your steps show beside them, so you need not narrate what you do.\n";

Deno.test("recipe: dsh's memory is the agent's own file, which no start writes over; Io's words are a file of their own; an older home's words are taken out and what the agent added after them is kept", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-r-" });
  const read = (p: string) => Deno.readTextFile(p).catch(() => undefined);
  try {
    // a home as an older Io left it: its words, and after them what the agent kept there
    const home = `${dir}/old`, memory = `${home}/.dsh/AGENTS.md`, words = `${home}/.agents/AGENTS.md`;
    await Deno.mkdir(`${home}/.dsh`, { recursive: true });
    await Deno.writeTextFile(memory, `${OLD_WORDS}\n## About the person\n\n- Their cat is called Miso.\n`);
    await runIn(home, "dsh.sh");
    assertEquals(await read(memory), "## About the person\n\n- Their cat is called Miso.\n", "what the agent added is its memory");
    const io = await read(words) ?? "";
    assert(io.startsWith("# You, in Io\n") && io.includes(`Your memory is the file ${memory}: it is yours, and Io never writes it.`), io);
    assert(io.includes(`This file, ${words}, is Io's and is written anew at every start`), "Io's words say which file is whose");
    // a stop, a restart, a new version: the memory as the agent left it, byte for byte; Io's words written anew
    await Deno.writeTextFile(memory, "- Their brother is called Tavi.\n", { append: true });
    await Deno.writeTextFile(words, "the agent wrote here\n", { append: true });
    await runIn(home, "dsh.sh");
    assertEquals(await read(memory), "## About the person\n\n- Their cat is called Miso.\n- Their brother is called Tavi.\n");
    assertEquals(await read(words), io, "Io's words are written anew");

    // a home where the agent kept nothing after the words: a memory of its own, begun; and a new home the same
    for (const [name, before] of [["kept-nothing", OLD_WORDS], ["new", undefined]] as const) {
      const h = `${dir}/${name}`;
      await Deno.mkdir(`${h}/.dsh`, { recursive: true });
      if (before) await Deno.writeTextFile(`${h}/.dsh/AGENTS.md`, before);
      await runIn(h, "dsh.sh");
      assertEquals(await read(`${h}/.dsh/AGENTS.md`), "# What you remember\n\n(Yours alone: Io never writes here.)\n", name);
      assert((await read(`${h}/.agents/AGENTS.md`))?.startsWith("# You, in Io\n"), name);
    }

    // a memory that begins as Io's words did but is the agent's own now (their last line is not in it), or that the
    // agent emptied: left as it is
    for (const [name, mine] of [["rewritten", "# You, in Io\n\nMy own notes, under the old heading.\n"], ["emptied", ""]]) {
      const h = `${dir}/${name}`;
      await Deno.mkdir(`${h}/.dsh`, { recursive: true });
      await Deno.writeTextFile(`${h}/.dsh/AGENTS.md`, mine);
      await runIn(h, "dsh.sh");
      assertEquals(await read(`${h}/.dsh/AGENTS.md`), mine, name);
    }

    // the ACP recipe writes no words of Io's, and nothing over what the agent keeps
    const acp = `${dir}/acp`;
    await Deno.mkdir(`${acp}/.dsh`, { recursive: true });
    await Deno.writeTextFile(`${acp}/.dsh/AGENTS.md`, "- Their cat is called Miso.\n");
    await runIn(acp, "dsh-acp.sh");
    assertEquals(await read(`${acp}/.dsh/AGENTS.md`), "- Their cat is called Miso.\n");
    assertEquals(await read(`${acp}/.agents/AGENTS.md`), undefined);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("recipe: both dsh recipes give dsh's model the entry it brings, without the two kinds of change it would tell in the conversation, so a session made before a tool changed is asked with the whole list", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-r-" });
  try {
    for (const name of ["dsh.sh", "dsh-acp.sh"]) {
      const home = `${dir}/${name}`;
      await Deno.mkdir(home);
      await runIn(home, name);
      const patch = await Deno.readTextFile(`${home}/.dsh/cordis.patch.yml`);
      const flash = name === "dsh.sh" ? "deepseek-flash, name: DeepSeek-V4.1-Flash" : "deepseek-v4-flash, name: DeepSeek-V4-Flash";
      const entry = "- id: llm-deepseek\n  name: '@deepseek-ai/dsh-llm-deepseek-api-key'\n  config:\n    models:\n" +
        `      - { id: ${flash}, contextWindow: 1048576, inputModalities: [text, image] }\n` +
        "      - { id: deepseek-v4-pro, name: DeepSeek-V4-Pro, contextWindow: 1048576 }\n";
      assert(patch.includes(entry), `${name}:\n${patch}`);
      assert(!/toolUpdate|systemPromptUpdate/.test(patch), name);
      if (name === "dsh.sh") assert(patch.startsWith("- insert:\n    - id: mcp-io\n"), patch);
      for (const id of ["session-title-llm", "plugin-manager", "tool-plugin-manager"]) {
        assert(patch.includes(`- id: ${id}\n  disabled: true\n`), patch);
      }
      // Neither profile has a session log exporter to the model. ACP has no question tool.
      assert(!/id: (session-log-deepseek|tool-ask-user)\b/.test(patch), patch);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

const refused = async (path: string, says: string) => {
  const e = await readRecipe(path).then(() => undefined, (e) => e as Error);
  assert(e && e.message.includes(says), `${path}: ${e?.message}`);
};

Deno.test("recipe: read once, as a regular file of at most 256 KiB, with the protocol its own bytes say; a link, a pipe or a folder is never opened", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-r-" });
  try {
    const text = "#!/bin/sh\n# io-protocol: acp\nexec sleep 1\n";
    await Deno.writeTextFile(`${dir}/r.sh`, text);
    const r = await readRecipe(`${dir}/r.sh`);
    assertEquals([new TextDecoder().decode(r.bytes), r.said], [text, "acp"]);
    await Deno.writeTextFile(`${dir}/none.sh`, "#!/bin/sh\n#io-protocol: acp\n# io-protocol: ACP\n");
    assertEquals((await readRecipe(`${dir}/none.sh`)).said, undefined, "a line of its own, as it is spelled");
    // a recipe whose harness asks no model of the box's says so, in a line of its own (SPEC §14): Io's stand-in does
    assertEquals([r.own, (await readRecipe(`${dir}/none.sh`)).own], [undefined, undefined]);
    await Deno.writeTextFile(`${dir}/own.sh`, "# io-protocol: echo\n# io-model: none\nexec sleep 1\n");
    assertEquals((await readRecipe(`${dir}/own.sh`)).own, true);
    await Deno.writeTextFile(`${dir}/not.sh`, "# io-protocol: echo\n# io-model: None\n#io-model: none\n# io-model: none of them\n");
    assertEquals((await readRecipe(`${dir}/not.sh`)).own, undefined, "as it is spelled, and nothing else on its line");
    assertEquals((await readRecipe(new URL("../harness/echo.sh", import.meta.url).pathname)).own, true, "the stand-in's recipe asks none");
    for (const n of ["dsh", "dsh-acp"]) assertEquals((await readRecipe(new URL(`../harness/${n}.sh`, import.meta.url).pathname)).own, undefined, n);
    // the most, and a byte more
    await Deno.writeFile(`${dir}/big.sh`, new Uint8Array(RECIPE_MOST).fill(0x23));
    assertEquals((await readRecipe(`${dir}/big.sh`)).bytes.length, RECIPE_MOST);
    await Deno.writeFile(`${dir}/bigger.sh`, new Uint8Array(RECIPE_MOST + 1).fill(0x23));
    await refused(`${dir}/bigger.sh`, "is more than a recipe may be (256 KiB)");
    // a link to a file the reader may read (a key, say) is not followed; nor is a pipe opened (nothing waits on it)
    await Deno.symlink(`${dir}/r.sh`, `${dir}/link.sh`);
    await refused(`${dir}/link.sh`, "is not a file");
    assert((await new Deno.Command("mkfifo", { args: [`${dir}/pipe.sh`] }).output()).success);
    await refused(`${dir}/pipe.sh`, "is not a file");
    await refused(dir, "is not a file");
    assert(await readRecipe(`${dir}/missing.sh`).then(() => false, (e) => e instanceof Deno.errors.NotFound));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("recipe: on a trial model (IO_MODEL_TRIAL, from the door), Io's words say so, who reads what is asked, and the agent's first job; without it they say nothing of one", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-r-" });
  try {
    const last = "- Keep your messages short and plain. Your steps show beside them, so you need not narrate what you do.\n";
    await runIn(dir, "dsh.sh", { IO_MODEL_TRIAL: "1000000" });
    const on = await Deno.readTextFile(`${dir}/.agents/AGENTS.md`);
    assert(on.includes("- Your model is a trial that the service you were set up with lends you: 1000000 tokens a day"), on);
    assert(on.includes("read by that service's model computer") && on.includes("your first job is to help the person connect a"), on);
    assert(on.includes("You connect it with\n  set_model") && on.includes("never in this chat") && !on.includes("installer"), on);
    // (how fast it is and whether it cuts off are its block's to say, and the recipe is not told them: it promises neither)
    assert(!/priority|best-effort|cutoff|cut off/.test(on), on);
    assert(on.endsWith(last), "Io's words end as every version ended them (an older home's are found by that line)");
    // told who lends it, the words name them, as a person writes a name that ends in s
    await runIn(dir, "dsh.sh", { IO_MODEL_TRIAL: "1000000", IO_MODEL_TRIAL_BY: "Example Labs" });
    const named = (await Deno.readTextFile(`${dir}/.agents/AGENTS.md`)).replace(/\s+/g, " ");
    assert(named.includes("- Your model is a trial that Example Labs lends you: 1000000 tokens a day") && named.includes("read by Example Labs' model computer") && !named.includes("Labs's"), named);
    await runIn(dir, "dsh.sh");
    const off = await Deno.readTextFile(`${dir}/.agents/AGENTS.md`);
    assert(!off.includes("trial") && off.endsWith(last), off);
    // Io's words are in every request of the agent's (SPEC §13): they say what is particular to this workspace, and
    // fit their measure, on a model of the person's own and on the trial (the home as a real one is named)
    const bytes = (text: string) => new TextEncoder().encode(text.replaceAll(dir, "/home/cora")).length;
    assert(bytes(off) <= WORDS.own && bytes(on) <= WORDS.trial, `Io's words are ${bytes(off)} bytes, and ${bytes(on)} on the trial: over ${WORDS.own} and ${WORDS.trial}`);
    for (const cue of ["/work/uploads", "/shared", "/work or model", "io-agent add NAME", "io-agent run NAME [--env VAR]", "io-agent set NAME --protocol acp|events|text", "delegate", "desktop tool", "paying", "host tool", "ask_secret", "Your memory is the file"]) {
      assert(off.includes(cue), `Io's words say nothing of ${cue}`);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("recipe: Io's words say how the person's own browser is lent (through Io's extension, whose way in the extension's page on the service's site says), and, on a model of the person's own, which model it is; on the trial they name no model of the person's", async () => {
  const s = serving(SERVERS), dir = await Deno.makeTempDir({ prefix: "io-r-" });
  try {
    await runIn(dir, "dsh.sh", { IO_MODEL_URL: `${s.url}/sglang`, IO_MODEL_NAME: "deepseek-v4.1-flash" });
    // (read as words: the recipe wraps its lines)
    const own = (await Deno.readTextFile(`${dir}/.agents/AGENTS.md`)).replace(/\s+/g, " ");
    assert(own.includes("Io's extension") && own.includes("the extension's page on the service's site says how") && own.includes("browser tool"), own);
    assert(own.includes(" - Your model is deepseek-v4.1-flash, the one the person chose"), own);
    await runIn(dir, "dsh.sh", { IO_MODEL_URL: `${s.url}/sglang`, IO_MODEL_TRIAL: "1000000" });
    const trial = (await Deno.readTextFile(`${dir}/.agents/AGENTS.md`)).replace(/\s+/g, " ");
    assert(trial.includes("Io's extension") && !trial.includes("the one the person chose"), trial);
  } finally {
    await s.close();
    await Deno.remove(dir, { recursive: true });
  }
});

// What servers of models say of the model they serve, by the paths they answer at (each under a folder of its own,
// as an address with a path of its own): their list of models, and their own words where the list says no window.
const SERVERS: Record<string, unknown> = {
  "/vllm/v1/models": {
    object: "list",
    data: [
      { id: "Qwen/Qwen3-32B", object: "model", owned_by: "vllm", root: "Qwen/Qwen3-32B", max_model_len: 32768, permission: [{ id: "modelperm-1" }] },
      { id: "other", object: "model", max_model_len: 4096 },
    ],
  },
  "/sglang/v1/models": { object: "list", data: [{ id: "deepseek-v4.1-flash", object: "model", owned_by: "sglang", max_model_len: 262144 }] },
  "/openrouter/api/v1/models": {
    data: [{ id: "openai/gpt-x", context_length: 400000, architecture: { input_modalities: ["text", "image"] }, top_provider: { context_length: 128000, max_completion_tokens: 16384 } }],
  },
  "/groq/openai/v1/models": { object: "list", data: [{ id: "llama-3.3-70b-versatile", object: "model", context_window: 131072, max_completion_tokens: 32768 }] },
  "/lmstudio/v1/models": { data: [{ id: "qwen3-8b", object: "model", max_context_length: 32768, loaded_context_length: 8192 }] },
  "/mistral/v1/models": { data: [{ id: "mistral-large-latest", max_context_length: 131072, capabilities: { completion_chat: true, vision: true } }] },
  "/llamacpp/v1/models": {
    models: [{ name: "m.gguf", model: "m.gguf", capabilities: ["completion", "multimodal"] }],
    object: "list",
    data: [{ id: "m.gguf", object: "model", owned_by: "llamacpp", meta: { n_vocab: 151936, n_ctx_train: 131072 } }],
  },
  "/llamacpp/props": { default_generation_settings: { n_ctx: 8192 }, total_slots: 1 },
  "/llamacpp-alone/v1/models": { object: "list", data: [{ id: "m.gguf", object: "model", owned_by: "llamacpp", meta: { n_ctx_train: 40960 } }] },
  "/ollama/v1/models": { object: "list", data: [{ id: "llama3.2:latest", object: "model", created: 1, owned_by: "library" }] },
  "/ollama/api/ps": { models: [{ name: "llama3.2:latest", model: "llama3.2:latest", context_length: 4096 }] },
  "/ollama-unloaded/v1/models": { object: "list", data: [{ id: "qwen3:8b", object: "model", owned_by: "library" }] },
  "/ollama-unloaded/api/ps": { models: [] },
  "/litellm/v1/models": { object: "list", data: [{ id: "gpt-4o", object: "model", owned_by: "openai" }] },
  "/litellm/v1/model/info": { data: [{ model_name: "gpt-4o", model_info: { max_input_tokens: 128000, max_output_tokens: 16384 } }] },
  "/empty/v1/models": { object: "list", data: [] },
  "/badid/v1/models": { data: [{ id: "a model", max_model_len: 32768 }] },
  "/quote/v1/models": { data: [{ id: 'x"y', max_model_len: 32768 }] },
  "/number/v1/models": { data: [{ id: 42, max_model_len: 32768 }] },
  "/small/v1/models": { data: [{ id: "m", max_model_len: 512 }] },
  "/several/v1/models": { data: [{ id: "a", max_model_len: 4096 }, { id: "b", max_model_len: 8192 }] },
  "/huge/v1/models": { data: [{ id: "m", max_model_len: 1e9 }] },
  "/junk/v1/models": "not a list",
};

Deno.test("model: an address that says to ask again in a moment (503 with a short pause: a trial's key being renewed) is asked once more, and then read; one that says a long pause, or says it twice, told nothing", async () => {
  let n = 0, pause = "1";
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, () =>
    ++n === 1 ? new Response("ask again", { status: 503, headers: { "retry-after": pause } }) : Response.json({ data: [{ id: "m", max_model_len: 8192 }] }));
  try {
    const url = `http://127.0.0.1:${server.addr.port}`, t0 = Date.now();
    assertEquals(await modelAt(url, "w"), { id: "m", window: 8192, images: false });
    assert(n === 2 && Date.now() - t0 >= 900, `asked ${n} times, ${Date.now() - t0} ms`);
    (n = 0, pause = "60");
    assertEquals(await modelAt(url, "w"), undefined);
    assertEquals(n, 1, "a long pause is not waited out: the recipe keeps its program's own sizes, as before");
  } finally {
    await server.shutdown();
  }
});

Deno.test("model: the model an address serves, its only or else its first, with the window its server says it is served with, in each server's own field; nothing an address does not say, and nothing in a spelling a recipe cannot write", async () => {
  const s = serving(SERVERS, (path) => path === "/junk/v1/models" ? "{ not json" : JSON.stringify(SERVERS[path]));
  try {
    const at = (path: string) => modelAt(`${s.url}${path}`, "the-word");
    assertEquals(await at("/vllm"), { id: "Qwen/Qwen3-32B", window: 32768, images: false });
    assertEquals(await at("/vllm/"), { id: "Qwen/Qwen3-32B", window: 32768, images: false }, "a slash at the end is none");
    assertEquals(await at("/sglang"), { id: "deepseek-v4.1-flash", window: 262144, images: false });
    // (an address that names a version is asked as it is: OpenRouter's, Groq's)
    assertEquals(await at("/openrouter/api/v1"), { id: "openai/gpt-x", window: 128000, output: 16384, images: true }, "the top provider's, when less");
    assertEquals(await at("/groq/openai/v1"), { id: "llama-3.3-70b-versatile", window: 131072, output: 32768, images: false });
    assertEquals(await at("/lmstudio"), { id: "qwen3-8b", window: 8192, images: false }, "the one it is loaded with");
    assertEquals(await at("/mistral"), { id: "mistral-large-latest", window: 131072, images: true });
    // where the list says no window: the server's own words, and llama.cpp's trained size last
    assertEquals(await at("/llamacpp"), { id: "m.gguf", window: 8192, images: true });
    // (where llama.cpp's own words cannot be asked, its trained size is not taken for what it serves: no window)
    assertEquals(await at("/llamacpp-alone"), { id: "m.gguf", images: false });
    assertEquals(await at("/ollama"), { id: "llama3.2:latest", window: 4096, images: false });
    assertEquals(await at("/ollama-unloaded"), { id: "qwen3:8b", images: false }, "a model not loaded: its id, and no window");
    assertEquals(await at("/litellm"), { id: "gpt-4o", window: 128000, output: 16384, images: false });
    // what is not a window, an id or a list is not taken
    assertEquals(await at("/small"), { id: "m", images: false });
    assertEquals(await at("/huge"), { id: "m", images: false });
    for (const none of ["/none", "/empty", "/badid", "/quote", "/number", "/junk"]) assertEquals(await at(none), undefined, none);
    // of several, the one the person chose (IO_MODEL_NAME), where the list names it; an unlisted choice keeps its name without another model's sizes
    assertEquals(await modelAt(`${s.url}/several`, "the-word", fetch, "b"), { id: "b", window: 8192, images: false });
    assertEquals(await modelAt(`${s.url}/several`, "the-word", fetch, "c"), { id: "c", images: false });
    assertEquals(await at("/several"), { id: "a", window: 4096, images: false });
    assertEquals(await modelAt("not an address", "k"), undefined);
    // asked as OpenAI's clients ask, with the word in the key's place; the server's own words only where needed
    assert(s.asked.every((a) => a.auth === "Bearer the-word"), JSON.stringify(s.asked.slice(0, 3)));
    assertEquals(s.asked.filter((a) => a.path.startsWith("/vllm/")).map((a) => a.path), ["/vllm/v1/models", "/vllm/v1/models"]);
    assertEquals(s.asked.filter((a) => a.path.startsWith("/ollama/")).map((a) => a.path).sort(), ["/ollama/api/ps", "/ollama/props", "/ollama/v1/model/info", "/ollama/v1/models"]);
    assertEquals(addressesOf("http://10.0.2.2"), { api: "http://10.0.2.2/v1", root: "http://10.0.2.2" });
    assertEquals(addressesOf("https://openrouter.ai/api/v1/"), { api: "https://openrouter.ai/api/v1", root: "https://openrouter.ai/api" });
  } finally {
    await s.close();
  }
});

Deno.test("model: what a program is sized to for a window (an answer a quarter of it, the headroom an eighth, each at most 65,536, compacted at four fifths or at what is left), and the lines the recipes read", () => {
  assertEquals(sized(32768), { output: 8192, headroom: 4096, compact: 20480 });
  assertEquals(sized(16384), { output: 4096, headroom: 2048, compact: 10240 });
  assertEquals(sized(262144), { output: 65536, headroom: 32768, compact: 163840 });
  assertEquals(sized(1048576), { output: 65536, headroom: 65536, compact: 838860 });
  assertEquals(sized(128000, 16384), { output: 16384, headroom: 16000, compact: 95616 }, "less where the server says its answers are shorter");
  for (const w of [1024, 4096, 16384, 32768, 200000, 262144, 1048576, 100_000_000]) {
    const s = sized(w);
    assert(s.output > 0 && s.headroom > 0 && s.compact > 0 && s.compact + s.output + s.headroom <= w, `${w}: ${JSON.stringify(s)}`);
  }
  assertEquals(modelLines({ id: "m", window: 32768, images: false }), "id m\nwindow 32768\noutput 8192\nheadroom 4096\ncompact 20480\ncompact_ratio 0.625\nsummary_max 4096\ninput text");
  assertEquals(modelLines({ id: "m", images: true }), "id m\ninput text image");
  assertEquals(modelLines(undefined), "");
});

// A data URL supplies the model listing to the real runner offline. The appended /v1/models goes into its fragment.
const listing = (model: Record<string, unknown>) => `data:application/json,${encodeURIComponent(JSON.stringify({ data: [model] }))}#`;

Deno.test("model: output caps below 1K and decimal strings are honored without lowering the window minimum", async () => {
  const read = (context_length: unknown, max_output_tokens: unknown) =>
    modelAt(listing({ id: "m", context_length, max_output_tokens }), undefined);
  assertEquals(await read("32768", 256), { id: "m", window: 32768, output: 256, images: false });
  assertEquals(await read("512", "512"), { id: "m", output: 512, images: false });
  for (const invalid of [255, "512K", "1.5", "0x100", "1024\nauto: false", true]) {
    assertEquals(await read(32768, invalid), { id: "m", window: 32768, images: false });
  }
});

Deno.test("recipe: global and per-preset compaction satisfy dsh 0.4 pressure validation from 32K to 1M", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-r-" });
  try {
    for (const [window, output, ratio, headroom] of [
      [32_768, 8192, 0.625, 4096],
      [131_072, 32768, 0.625, 16384],
      [262_144, 65536, 0.625, 32768],
      [1_048_576, 65536, 0.8, 65536],
      [1_048_576, 8192, 0.8, 65536],
      [32_768, 256, 0.8, 4096],
    ]) {
      const url = listing({ id: "fixture", context_length: String(window), max_output_tokens: String(output) });
      for (const name of ["dsh.sh", "dsh-acp.sh"]) {
        const home = `${dir}/${name}-${window}-${output}`, presets = `${home}/runtime/node_modules/@deepseek-ai/dsh-web-app/presets`;
        await Deno.mkdir(presets, { recursive: true });
        for (const id of ["standard", "chat"]) {
          await Deno.writeTextFile(`${presets}/${id}.patch.yml`,
            `- insert:\n    - id: preset-${id}\n      name: '@deepseek-ai/dsh-agent-preset'\n      config:\n        id: ${id}\n        plugins:\n` +
            "          - id: compaction-basic\n            name: '@deepseek-ai/dsh-compaction-basic'\n" +
            (id === "chat" ? "            config:\n              auto: false\n              thresholdRatio: 0.99\n" : ""));
        }
        await runIn(home, name, { IO_MODEL_URL: url });
        const patch = await Deno.readTextFile(`${home}/.dsh/cordis.patch.yml`);
        assert(patch.includes(`defaultContextWindow: ${window}\n    maxTokens: ${output}\n`), patch);
        const rows = [...patch.matchAll(/^( *)- id: compaction-basic\n\1 {2}name: '@deepseek-ai\/dsh-compaction-basic'\n\1 {2}config:\n((?:\1 {4}.+\n)+)/gm)];
        assertEquals(rows.map((r) => r[1].length), name === "dsh.sh" ? [0, 6, 6] : [0], patch);
        for (const row of rows) {
          const values = row[2].trim().split("\n").map((line) => line.trim().split(": "));
          assertEquals(values, [["auto", "true"], ["thresholdRatio", String(ratio)], ["headroomTokens", String(headroom)], ["maxTokens", String(Math.min(headroom, output))]]);
          // dsh-compaction-basic resolveCompactSpec and fittedOutputCap leave a margin for estimation error.
          const { thresholdRatio, headroomTokens, maxTokens } = Object.fromEntries(values);
          const threshold = Math.floor(Math.min(window * +thresholdRatio, window - +headroomTokens));
          const room = window - threshold;
          const fitted = Math.min(+maxTokens, Math.floor(room - Math.min(32768, room / 4)));
          assert(threshold > 0 && room >= output + +headroomTokens && fitted >= Math.min(16384, +maxTokens), patch);
        }
      }
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("recipe: Web plan mode keeps /plan off and routes approval through Io even without a model listing", async () => {
  const home = await Deno.makeTempDir({ prefix: "io-r-" });
  try {
    const presets = `${home}/runtime/node_modules/@deepseek-ai/dsh-web-app/presets`;
    await Deno.mkdir(presets, { recursive: true });
    await Deno.writeTextFile(`${presets}/standard.patch.yml`, `- insert:
    - id: preset-standard
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: standard
        plugins:
          - id: planning
            name: cordis:group
            config:
              - id: plan-mode
                name: '@deepseek-ai/dsh-plan-mode'
                config:
                  section: |
                    Always call exit_plan_mode.

                    Never reply in chat.
          - id: command-goal
            name: '@deepseek-ai/dsh-command-goal'
`);
    await runIn(home, "dsh.sh");
    const patch = await Deno.readTextFile(`${home}/.dsh/cordis.patch.yml`);
    assert(patch.includes("- id: user-questions\n  disabled: true\n"), patch);
    assert(patch.includes("name: '@deepseek-ai/dsh-plan-mode'\n            config:\n              section: |\n                Plan mode is read-only."), patch);
    assert(patch.includes("complete plan in chat") && patch.includes("mcp__io__ask") && patch.includes("/plan off"), patch);
    assert(!/Always call|Never reply/.test(patch) && patch.includes("      - id: command-goal\n"), patch);
  } finally {
    await Deno.remove(home, { recursive: true });
    await Deno.remove(home + ".opt", { recursive: true });
  }
});

Deno.test("recipe: dsh's presets are stated again without dsh's own question tool, and with a single compaction policy for the served window", async () => {
  const s = serving(SERVERS);
  const dir = await Deno.makeTempDir({ prefix: "io-r-" });
  try {
    // A shortened dsh 0.4.0-rc.1 web preset.
    const preset = "# Agent preset standard\n- insert:\n    - id: preset-standard\n      name: '@deepseek-ai/dsh-agent-preset'\n      config:\n" +
      "        id: standard\n        plugins:\n          - id: tool-ask-user\n            name: '@deepseek-ai/dsh-tool-ask-user'\n" +
      "          - id: tool-plugin-manager\n            name: '@deepseek-ai/dsh-plugin-manager/tools'\n" +
      "          - id: tool-plugin-market\n            name: '@deepseek-ai/dsh-plugin-market/tools'\n            disabled: true\n" +
      "          - id: compaction\n            name: cordis:group\n            group: true\n            config:\n" +
      "              - id: compaction-basic\n                name: '@deepseek-ai/dsh-compaction-basic'\n" +
      "              - id: command-compact\n                name: '@deepseek-ai/dsh-command-compact'\n";
    const configured = preset.replace("dsh-compaction-basic'\n", "dsh-compaction-basic'\n                config:\n                  thresholdRatio: 0.7\n");
    const stated = (rows: string) =>
      "# Agent preset standard\n- id: preset-standard\n  name: '@deepseek-ai/dsh-agent-preset'\n  config:\n    id: standard\n    plugins:\n" +
      "      - id: compaction\n        name: cordis:group\n        group: true\n        config:\n          - id: compaction-basic\n" +
      `            name: '@deepseek-ai/dsh-compaction-basic'\n${rows}          - id: command-compact\n            name: '@deepseek-ai/dsh-command-compact'\n`;
    const policy = stated("            config:\n              auto: true\n              thresholdRatio: 0.625\n              headroomTokens: 4096\n              maxTokens: 4096\n");
    const cases = [
      ["sized", preset, `${s.url}/vllm`, policy],
      ["its-own", configured, `${s.url}/vllm`, policy],
      ["silent", preset, `${s.url}/none`, stated("")],
    ] as const;
    for (const [name, text, url, expected] of cases) {
      const home = `${dir}/${name}`, presets = `${home}/runtime/node_modules/@deepseek-ai/dsh-web-app/presets`;
      await Deno.mkdir(presets, { recursive: true });
      await Deno.writeTextFile(`${presets}/standard.patch.yml`, text);
      await runIn(home, "dsh.sh", { IO_MODEL_URL: url, IO_MODEL_KEY: "the-word" });
      const patch = await Deno.readTextFile(`${home}/.dsh/cordis.patch.yml`);
      assertEquals(patch.slice(patch.indexOf("# Agent preset standard")), expected, name);
    }
  } finally {
    await s.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("recipe: each of the two sizes its program by the model its address serves, by that model's id; where the address says nothing, each keeps its program's own", async () => {
  const s = serving(SERVERS);
  const dir = await Deno.makeTempDir({ prefix: "io-r-" });
  try {
    const at = (path: string) => ({ IO_MODEL_URL: `${s.url}${path}`, IO_MODEL_KEY: "the-word" });
    // dsh, as the person's own agent and behind ACP: the entry, new sessions' model, and the compaction's headroom
    for (const name of ["dsh.sh", "dsh-acp.sh"]) {
      const home = `${dir}/sized-${name}`;
      await Deno.mkdir(home);
      await runIn(home, name, at("/vllm"));
      const patch = await Deno.readTextFile(`${home}/.dsh/cordis.patch.yml`);
      // (dsh behind ACP makes its sessions by a row of its own, `acp`, and reads no other default)
      const sessions = name === "dsh.sh"
        ? "- id: agent-default-model\n  name: '@deepseek-ai/dsh-agent-default-model'\n  config:\n    provider: deepseek-official\n"
        : "- id: acp\n  config:\n    provider: deepseek-official\n";
      const rows = "- id: llm-deepseek\n  name: '@deepseek-ai/dsh-llm-deepseek-api-key'\n  config:\n    defaultContextWindow: 32768\n    maxTokens: 8192\n    models:\n" +
        '      - { id: "Qwen/Qwen3-32B", name: "Qwen/Qwen3-32B", contextWindow: 32768, maxTokens: 8192, inputModalities: [text] }\n' +
        sessions + '    model: "Qwen/Qwen3-32B"\n' +
        "- id: compaction-basic\n  name: '@deepseek-ai/dsh-compaction-basic'\n  config:\n    auto: true\n    thresholdRatio: 0.625\n    headroomTokens: 4096\n    maxTokens: 4096\n";
      assert(patch.includes(rows), `${name}:\n${patch}`);
      assert(!/deepseek-flash|toolUpdate|systemPromptUpdate/.test(patch) && (name === "dsh.sh" || !patch.includes("agent-default-model")), name);
      assert(patch.includes("- id: session-title-llm\n  disabled: true\n"), name);
      // a model the address names without a window: its id, and dsh's own sizes
      const named = `${dir}/named-${name}`;
      await Deno.mkdir(named);
      await runIn(named, name, at("/ollama-unloaded"));
      const p = await Deno.readTextFile(`${named}/.dsh/cordis.patch.yml`);
      assert(p.includes('    models:\n      - { id: "qwen3:8b", name: "qwen3:8b", inputModalities: [text] }\n') && p.includes('    model: "qwen3:8b"\n'), p);
      assert(!/defaultContextWindow|compaction-basic|deepseek-flash/.test(p), p);
      // one that takes images says so
      const seeing = `${dir}/seeing-${name}`;
      await Deno.mkdir(seeing);
      await runIn(seeing, name, at("/openrouter/api/v1"));
      assert((await Deno.readTextFile(`${seeing}/.dsh/cordis.patch.yml`)).includes("maxTokens: 16384, inputModalities: [text, image] }"), name);
    }
    // an address that says nothing of its model: each keeps its program's own (dsh: the entry it brings)
    for (const name of ["dsh.sh", "dsh-acp.sh"]) {
      const home = `${dir}/silent-${name}`;
      await Deno.mkdir(home);
      await runIn(home, name, at("/none"));
      const p = await Deno.readTextFile(`${home}/.dsh/cordis.patch.yml`);
      const flash = name === "dsh.sh" ? "deepseek-flash" : "deepseek-v4-flash";
      assert(p.includes(`      - { id: ${flash},`) && !/agent-default-model|compaction-basic|- id: acp\n/.test(p), p);
    }
  } finally {
    await s.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("recipe: the desktop's tool waits for a desktop that is not up for less time than any harness gives a call of it (dsh behind ACP: a minute; the dsh recipe: its own setting), so that it answers before the harness gives the call up, and makes no step after", async () => {
  // (dsh behind ACP gives a server Io attaches through ACP its own deadline for a call, which ACP has no field to change)
  assert(DESKTOP_WAIT < ACP_TOOL_DEADLINE, `${DESKTOP_WAIT} ms against ${ACP_TOOL_DEADLINE} ms`);
  const recipe = await Deno.readTextFile(new URL("../harness/dsh.sh", import.meta.url));
  const computer = /- id: mcp-computer\n(?: {6}.*\n)*? {8}toolCallTimeoutMs: (\d+)/.exec(recipe)?.[1];
  assert(computer && DESKTOP_WAIT < +computer, `the dsh recipe gives the desktop's tool ${computer} ms`);
});

Deno.test("recipe: each of the two asks Io's runner on the runtime's cache that root fills, never on one in its user's home, which is that user's to change (what an agent left there would stand in for the runner)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-r-" });
  try {
    for (const name of ["dsh.sh", "dsh-acp.sh"]) {
      const home = `${dir}/${name}`;
      await Deno.mkdir(home);
      // (no model is at that address: only the run itself is looked at)
      await runIn(home, name, { IO_MODEL_URL: "http://127.0.0.1:21999/v1" });
      assertEquals((await Deno.readTextFile(`${home}.opt/deno.dirs`)).split("\n")[0], "/var/cache/io-deno", name);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
