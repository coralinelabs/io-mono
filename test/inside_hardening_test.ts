import { assert, assertEquals, assertRejects } from "./assert.ts";
import { changes, endLine, look, modelAt, runTask, type Way, Transcript } from "../src/inside/agent.ts";
import { clearPoolFiles, processCount } from "../src/inside/guest.ts";
import { filesHandler } from "../src/inside/files.ts";
import { pastedKeys } from "../src/inside/screen.ts";
import { shellCommand } from "../src/inside/term.ts";

async function withFolder(job: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.realPath(await Deno.makeTempDir({ dir: Deno.cwd(), prefix: ".io-inside-" }));
  try {
    await job(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("guest: only a confirmed pgrep count permits worker cleanup", () => {
  assertEquals(processCount(0, "42\n"), 42);
  assertEquals(processCount(1, "0\n"), 0);
  assertEquals(processCount(1, ""), 0);
  for (const [code, text] of [[2, "0"], [3, ""], [0, ""], [0, "0"], [0, "-1"], [1, "1"], [0, "no"], [0, "1e2"], [0, "3\n2"]] as const) {
    let rejected = false;
    try {
      processCount(code, text);
    } catch {
      rejected = true;
    }
    assert(rejected, `pgrep ${code}: ${text}`);
  }
});

Deno.test({
  name: "guest: pool cleanup recreates private directories, clears temporary entries and never follows links",
  ignore: Deno.build.os !== "linux",
  fn: () => withFolder(async (dir) => {
    const home = `${dir}/home`, runs = `${dir}/runs`, temps = ["tmp", "var-tmp", "shm"].map((n) => `${dir}/${n}`);
    const owner = { uid: Deno.uid()!, gid: Deno.gid()! };
    await Deno.mkdir(`${dir}/outside`);
    await Deno.writeTextFile(`${dir}/outside/keep`, "mine");
    for (const d of [home, runs, ...temps]) {
      await Deno.mkdir(`${d}/nested`, { recursive: true });
      await Deno.symlink(`${dir}/outside`, `${d}/nested/link`);
      await Deno.writeTextFile(`${d}/nested/worker`, "old instructions");
    }
    await clearPoolFiles(owner, home, runs, temps);
    for (const d of [home, runs, ...temps]) assertEquals(await Array.fromAsync(Deno.readDir(d)), []);
    for (const d of [home, runs]) {
      const info = await Deno.lstat(d);
      assertEquals([info.uid, info.gid, info.mode! & 0o777], [owner.uid, owner.gid, 0o700]);
    }
    await Deno.remove(runs);
    await Deno.symlink(`${dir}/outside`, runs);
    await clearPoolFiles(owner, home, runs, temps);
    assert((await Deno.lstat(runs)).isDirectory);
    assertEquals(await Deno.readTextFile(`${dir}/outside/keep`), "mine");
    await Deno.symlink(`${dir}/outside`, `${dir}/bad`);
    await assertRejects(() => clearPoolFiles(owner, home, runs, [`${dir}/bad`]), "invalid temporary");
  }),
});

Deno.test("agent: a missing explicit model never takes the first model's ID, limits, or image capability", async () => {
  const ask = () => Promise.resolve(Response.json({
    data: [{ id: "other", max_model_len: 65536, max_output_tokens: 4096, capabilities: { vision: true } }],
  }));
  assertEquals(await modelAt("https://provider.invalid", undefined, ask, "wanted"), { id: "wanted", images: false });
  assertEquals(await modelAt("https://provider.invalid", undefined, ask, "invalid\nname"), undefined);
  assertEquals(await modelAt("https://provider.invalid", undefined, ask), { id: "other", window: 65536, output: 4096, images: true });
});

const tokens = { IO_DELEGATE_TOKEN: "private-delegation", IO_MODEL_KEY: "private-model" };
const both = Object.values(tokens).join(" ");
const masked = "[redacted] [redacted]";

Deno.test("agent: redact credentials in transcripts and every nested string of the runner's last line", () =>
  withFolder(async (dir) => {
    const file = `${dir}/entry`;
    const transcript = new Transcript(await Deno.create(file), 128, tokens);
    transcript.line(both);
    transcript.close();
    assertEquals(await Deno.readTextFile(file), masked + "\n");
    const line = endLine({ answer: both, why: both, files: [{ path: both }] }, tokens);
    assertEquals(JSON.parse(line).end, { answer: masked, why: masked, files: [{ path: masked }] });
  }));

Deno.test("agent: events, text, ACP, failures and saved sessions all filter both run tokens", () =>
  withFolder(async (cwd) => {
    const run = async (way: Way) => {
      const lines: unknown[] = [];
      const output = await runTask({
        cwd, task: both, way, env: { ...tokens, HOME: cwd, IO_DELEGATE_SOCK: "/io.sock" },
        transcript: { line: (t) => lines.push(t) }, stop: new AbortController().signal,
        told: (event) => lines.push(event), keep: (id) => lines.push(id),
      });
      const all = JSON.stringify([output, lines]);
      for (const secret of Object.values(tokens)) assert(!all.includes(secret), "a token escaped a run");
      assert(output.answer.includes(masked), JSON.stringify(output));
      assert(JSON.stringify(lines).includes(masked), "redacted output missing");
      return output;
    };
    const text = await run({
      protocol: "text",
      command: ["/bin/sh", "-c", 'printf private-; sleep 0.01; echo "delegation $IO_MODEL_KEY"; echo "$IO_TASK" >&2; exit 3'],
    });
    assertEquals(text.why, `it ended with exit 3: ${masked}`);
    const events = await run({
      protocol: "events",
      command: ["/bin/sh", "-c", `echo "$IO_TASK"
        echo '{"step":"${both}","text":"${both}","path":"/${both}"}'
        echo '{"ended":"${both}","how":"failed","note":"${both}"}'
        echo '{"answer":"${both}"}'
        echo '{"session":"${both}"}'
        echo '{"failed":"${both}"}'`],
    });
    assertEquals([events.why, events.session], [masked, masked]);
    const acp = await run({
      protocol: "acp",
      command: [Deno.execPath(), "run", "--quiet", "--no-config", "-A", new URL("./fixtures/agents/acp.ts", import.meta.url).pathname],
    });
    assertEquals(acp.how, "done");
  }));

Deno.test({
  name: "agent: bare commands stay in their runner's process group in both tiers",
  ignore: Deno.build.os === "windows",
  fn: () => withFolder(async (cwd) => {
    const pgid = await new Deno.Command("/bin/ps", { args: ["-o", "pgid=", "-p", String(Deno.pid)] }).output();
    assert(pgid.success);
    for (const IO_TIER of ["1", "2"]) {
      const result = await runTask({
        cwd, task: "test", env: { IO_BARE_METAL: "1", IO_TIER }, stop: new AbortController().signal,
        way: { protocol: "text", command: ["/bin/sh", "-c", '/bin/ps -o pgid= -p "$$"'] },
        transcript: { line() {} }, told() {}, keep() {},
      });
      assertEquals(result.answer.trim(), new TextDecoder().decode(pgid.stdout).trim());
    }
  }),
});

Deno.test({
  name: "agent: file fingerprints detect chmod, inode replacement with preserved size and mtime, links, and empty directories",
  ignore: Deno.build.os === "windows",
  fn: () => withFolder(async (dir) => {
    const file = `${dir}/f`;
    await Deno.writeTextFile(file, "abc", { mode: 0o600 });
    await Deno.mkdir(`${dir}/d`);
    await Deno.symlink(file, `${dir}/l`);
    const before = (await look(dir))!, info = await Deno.lstat(file);
    assertEquals(before.get(file), ["file", 3, info.mtime?.getTime(), info.ctime?.getTime(), info.mode, info.ino].join(":"));
    assert(before.get(`${dir}/d`)?.startsWith("dir:"));
    assert(before.get(`${dir}/l`)?.startsWith("symlink:"));
    await Deno.chmod(file, 0o700);
    const after = (await look(dir))!;
    assertEquals(changes(before, after), [{ path: file, change: "changed" }]);
    await Deno.writeTextFile(`${dir}/new`, "xyz", { mode: 0o700 });
    await Deno.utime(`${dir}/new`, info.atime!, info.mtime!);
    await Deno.rename(`${dir}/new`, file);
    assertEquals(changes(after, (await look(dir))!), [{ path: file, change: "changed" }]);
  }),
});

function service(work: string, root?: string) {
  const handler = filesHandler("test", { work, root, map: true });
  return (op: string, path: string, fields: Record<string, string> = {}, body?: string) => {
    const url = new URL(`http://files.invalid/${op}`);
    url.search = new URLSearchParams({ path, ...fields }).toString();
    return handler(new Request(url, { headers: { authorization: "Bearer test" }, method: body ? "POST" : "GET", body }));
  };
}

Deno.test("files: single and multi-chunk commits race on a canonical path without overwrite or stale temporary files", () =>
  withFolder(async (dir) => {
    const call = service(dir);
    const put = (path: string, data: string, rev = "final", offset = 0) =>
      call("put", path, { rev, offset: String(offset) }, btoa(data));
    await Deno.mkdir(`${dir}/folder`);
    const paths = ["/work/folder/../one", "/work/one"];
    const single = await Promise.all(paths.map((path, i) => put(path, String(i))));
    assertEquals(single.map((x) => x.status).sort(), [200, 409]);
    assertEquals(await single.find((x) => x.status === 409)!.text(), "upload destination already exists");
    assertEquals(await Deno.readTextFile(`${dir}/one`), String(single.findIndex((x) => x.ok)));
    const sessions = await Promise.all(paths.map(async (path, i) => (await (await put(path + "2", String(i), "")).json()).rev));
    assertEquals((await put("/work/other", "x", sessions[0], 1)).status, 409);
    const multi = await Promise.all(sessions.map((rev, i) => put("/work/one2", String(i), `${rev}:final`, 1)));
    assertEquals(multi.map((x) => x.status).sort(), [200, 409]);
    assertEquals(await Deno.readTextFile(`${dir}/one2`), String(multi.findIndex((x) => x.ok)).repeat(2));
    assert(!(await Array.fromAsync(Deno.readDir(dir))).some((e) => e.name.endsWith(".tmp")));
  }));

Deno.test("files: mapped paths handle Windows separators and enforce the canonical root", () =>
  withFolder(async (dir) => {
    const root = `${dir}/public`;
    await Deno.mkdir(root);
    await Deno.writeTextFile(`${root}/ok`, "inside");
    await Deno.writeTextFile(`${dir}/private`, "outside");
    const call = service(root, root);
    assertEquals((await (await call("read", "/shared\\ok")).json()).text, "inside");
    for (const path of ["/shared\\..\\private", "/shared/../private", `${dir}/private`, `${dir}/publicity`]) {
      assertEquals((await call("read", path)).status, 403);
      assertEquals((await call("write", path, {}, "oops")).status, 403);
    }
    assert(!(await call("read", "Z:\\elsewhere\\file")).ok);
    const bare = service(root);
    for (const path of [`${dir}/private`, "//work/ok", "/work/../private", "/work\\..\\private", "/shared/ok"]) {
      assertEquals((await bare("read", path)).status, 403);
      assertEquals((await bare("put", path, { rev: "final" }, btoa("oops"))).status, 403);
    }
    assertEquals((await bare("read", "/work/ok")).status, 200);
    assertEquals((await bare("chunk", "/zip/" + "a".repeat(32))).status, 404);
    if (Deno.build.os !== "windows") {
      await Deno.symlink(dir, `${root}/link`);
      assertEquals((await call("read", "/shared/link/private")).status, 403);
    }
    assertEquals(await Deno.readTextFile(`${dir}/private`), "outside");
  }));

Deno.test("files: legacy listings remain arrays and pagination continues deterministically after the 5000th entry", () =>
  withFolder(async (dir) => {
    for (let i = 5001; i >= 0; i--) Deno.writeTextFileSync(`${dir}/${String(i).padStart(4, "0")}`, "");
    const call = service(dir);
    const legacy = await call("list", "/work"), items = await legacy.json();
    assert(Array.isArray(items));
    assertEquals([items.length, items[0].name, items.at(-1).name], [5000, "0000", "4999"]);
    assertEquals([legacy.headers.get("x-io-truncated"), legacy.headers.get("x-io-next-offset")], ["true", "5000"]);
    const first = await (await call("list", "/work", { offset: "0" })).json();
    assertEquals([first.entries.length, first.total, first.truncated, first.nextOffset], [5000, 5002, true, 5000]);
    const next = await (await call("list", "/work", { offset: String(first.nextOffset), limit: "2" })).json();
    assertEquals([next.entries[0].name, next.entries[1].name, next.truncated, next.nextOffset], ["5000", "5001", false, null]);
    assertEquals((await call("list", "/work", { offset: "-1" })).status, 400);
  }));

Deno.test("screen: CRLF emits one Return and standalone CR and LF still work", () => {
  assertEquals([...pastedKeys("a\r\nb\rc\n")], [97, 0xff0d, 98, 0xff0d, 99, 0xff0d]);
});

Deno.test("term: interactive commands follow BSD and util-linux script syntax", () => {
  assertEquals(shellCommand(null, "darwin"), ["script", "-q", "/dev/null", "bash", "-i"]);
  assertEquals(shellCommand(null, "linux"), ["script", "-qfec", "bash -i", "/dev/null"]);
  assertEquals(shellCommand("echo test", "darwin"), ["sh", "-c", "exec 2>&1\necho test"]);
});
