// A terminal device (`io join`, `io chat`, src/main.ts) against a box on this computer, through a relay of this tree:
// the door's offers, and a newcomer's note, are held to the door's time as the device counts it, not to the device's
// own clock (SPEC §6.8, §11).
import { assert, assertEquals } from "./assert.ts";
import { BoxServer } from "../src/box/box.ts";
import { streamPipe } from "../src/box/console.ts";
import { Logs } from "../src/box/logs.ts";
import { linkRelay } from "../src/box/relaylink.ts";
import { b64, hex, random, unb64, utf8 } from "../src/core/bytes.ts";
import { pipePair } from "../src/core/channel.ts";
import { Client } from "../src/core/client.ts";
import { exportSecret, fpOf, generate, importSecret, publicBytes, sign } from "../src/core/keys.ts";
import { decodeLetNote, encodeLetNote } from "../src/core/note.ts";
import { SIZE } from "../src/core/suite.ts";
import { parsePairLink } from "../src/core/wire.ts";
import { doorClient, serveDoor } from "../src/door/socket.ts";
import { Door } from "../src/exec/door.ts";
import { Keeper } from "../src/exec/secrets.ts";
import { readState, replaceFile } from "../src/exec/state.ts";
import { Vault } from "../src/exec/vault.ts";
import { Relay } from "../src/relay/relay.ts";
import { context, newBox, TEST_CONSOLE_KEY } from "./world.ts";

const repo = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const opts = { sanitizeResources: false, sanitizeOps: false };

Deno.test("pair: only an empty box at a terminal offers its pinned link, and only the returned note lets the browser in", opts, async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-pair-" }), { root, daemon, pub, id } = await newBox();
  const sock = `${dir}/run/door.sock`, path = `${dir}/box/console.sock`, stop = new AbortController();
  for (const sub of ["run", "box", "door"]) await Deno.mkdir(`${dir}/${sub}`);
  const pin = { box: id, root: root.pub, relay: "https://pinned.example/relay" };
  await replaceFile(`${dir}/door/pin.json`, pin);
  await replaceFile(`${dir}/root.key`, exportSecret(root));
  await replaceFile(`${dir}/box.pub`, pub);
  await replaceFile(`${dir}/box/config.json`, { box: id, pub, consoleKey: TEST_CONSOLE_KEY, relay: "https://daemon.example" });
  const logs = await Logs.create(`${dir}/box`, pub);
  const door = await Door.open({ logs: `${dir}/box`, own: `${dir}/door`, boxId: id, root: pub.root, key: root });
  await new Promise<void>((up) => void serveDoor(door, sock, {}, up, stop.signal));
  const box = new BoxServer(daemon, logs, doorClient(sock), { consoleKey: TEST_CONSOLE_KEY });
  await box.start();
  const socket = Deno.listen({ transport: "unix", path });
  const serving = (async () => {
    for await (const conn of socket) await box.serve(streamPipe(conn), { console: true });
  })();
  // Only the presence of a terminal is simulated. Run the installed command's permissions, both sockets and
  // the actual admission checks, with no external relay and no enrollment material in a test failure.
  const pair = async (input = "", ttyIn = true, ttyOut = true, given?: string) => {
    await Deno.writeTextFile(`${dir}/terminal.ts`, `
      Deno.stdin.isTerminal = () => ${ttyIn};
      Deno.stdout.isTerminal = () => ${ttyOut};
      Deno.stdin.setRaw = () => {};
    `);
    const p = new Deno.Command(Deno.execPath(), {
      args: ["run", "--quiet", "--cached-only", `--allow-read=${dir}`, `--allow-write=${dir}`, `--allow-net=unix:${path},unix:${sock}`,
        "--allow-env=HOME,IO_LET_NOTE", "--preload", `${dir}/terminal.ts`, `${repo}/src/main.ts`, "pair", "--dir", dir],
      cwd: repo, clearEnv: true, stdin: "piped", stdout: "piped", stderr: "piped",
      env: { HOME: dir, DENO_DIR: Deno.env.get("DENO_DIR") ?? "", DENO_NO_UPDATE_CHECK: "1", ...(given === undefined ? {} : { IO_LET_NOTE: given }) },
    }).spawn();
    const writer = p.stdin.getWriter();
    await writer.write(utf8.encode(input + "\n"));
    await writer.close();
    const out = await p.output();
    const text = new TextDecoder().decode(out.stdout), error = new TextDecoder().decode(out.stderr);
    assert(!error.includes("io-claude://") && !(text + error).includes("io-let5."));
    return { ok: out.success, link: text.match(/io-claude:\/\/pair\?\S+/)?.[0], error };
  };
  try {
    const first = await pair();
    assert(first.link && !first.ok);
    const address = parsePairLink(first.link);
    assertEquals([address.box, address.relay], [id, pin.relay]);
    assertEquals((await door.reading()).roster.devices.size, 0);
    for (const result of [await pair("", false), await pair("", true, false), await pair("", true, true, "invalid")]) {
      assert(!result.link && !result.ok);
    }
    await replaceFile(`${dir}/door/pin.json`, { ...pin, root: daemon.pub });
    const mismatch = await pair();
    assert(!mismatch.link && !mismatch.ok && mismatch.error.includes("Door pin"));
    await replaceFile(`${dir}/door/pin.json`, pin);
    const browser = await generate();
    const note = encodeLetNote({ target: hex(unb64(id, SIZE.id)), requestId: random(32), expires: Date.now() + 60_000,
      label: "Browser", public: publicBytes(browser.pub), token: random(32) });
    const result = await pair(note);
    assert(result.ok && result.link && parsePairLink(result.link).code !== address.code);
    assert((await door.reading()).roster.devices.has(browser.id));
    const again = await pair();
    assert(!again.link && !again.ok && again.error.includes("connect"), again.error);
  } finally {
    socket.close();
    box.close();
    await serving;
    stop.abort();
    door.close();
    await logs.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("join: a terminal device whose clock is ahead (by 90 seconds, which the box's channel takes) joins, gives the door its vault secret and lets another device in, holding the door's offer and the newcomer's note to the door's time", opts, async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-join-" }), { root, daemon, pub, id } = await newBox();
  const sock = `${dir}/door.sock`, home = `${dir}/laptop`, stop = new AbortController();
  await Deno.mkdir(`${dir}/box`);
  const logs = await Logs.create(`${dir}/box`, pub);
  const door = await Door.open({ logs: `${dir}/box`, own: `${dir}/door`, boxId: id, root: pub.root, key: root });
  const vault = await Vault.open({ path: `${dir}/door/vault.json`, boxId: id, root, bootId: door.bootId });
  const keeper = await Keeper.open({ key: root, boxId: id, store: vault, reading: () => door.reading(), authority: door.authority });
  await new Promise<void>((up) => void serveDoor(door, sock, {}, up, stop.signal, { keeper }));
  const box = new BoxServer(daemon, logs, doorClient(sock), { consoleKey: TEST_CONSOLE_KEY });
  await box.start();
  const relay = new Relay({ local: true, pkg: utf8.encode("io"), names: (key) => ({ get: () => readState(`${dir}/${key}.json`), put: (v) => replaceFile(`${dir}/${key}.json`, v) }) });
  const http = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req, info) => relay.handle(req, info));
  const origin = `http://127.0.0.1:${http.addr.port}`;
  const link = linkRelay(origin, daemon, pub, id, (pipe, m1) => box.serve(pipe, { m1 }), undefined, (m1) => box.allowM1(m1));
  // (the device's clock, 90 seconds ahead of the computer's: past the minute of a vault offer, within the channel's two)
  await Deno.writeTextFile(`${dir}/ahead.ts`, "const now = Date.now;\nDate.now = () => now() + 90_000;\n");
  const io = (words: string[], stdin: "null" | "piped" = "null") =>
    new Deno.Command(Deno.execPath(), {
      args: ["run", "--quiet", "--cached-only", "--allow-all", "--preload", `${dir}/ahead.ts`, `${repo}/src/main.ts`, ...words, "--home", home],
      cwd: repo, clearEnv: true, stdin, stdout: "piped", stderr: "piped",
      env: { HOME: dir, PATH: "/usr/bin:/bin", TMPDIR: Deno.env.get("TMPDIR") ?? "/tmp", DENO_DIR: Deno.env.get("DENO_DIR") ?? "", DENO_NO_UPDATE_CHECK: "1" },
    }).spawn();
  /** What a run said, but for the enrollment note it says again while it joins. */
  const said = async (p: Deno.ChildProcess) => {
    const out = await p.output();
    return { code: out.code, text: (new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr)).replace(/^io-let5\..*\n/m, "") };
  };
  let chat: Deno.ChildProcess | undefined;
  try {
    for (let i = 0; !(await fetch(`${origin}/key/${id}`).then((r) => (r.body?.cancel(), r.ok), () => false)); i++) {
      assert(i < 200, "the box registered at the relay");
      await new Promise((r) => setTimeout(r, 50));
    }
    // the device makes its key and its enrollment note (and is stopped once it has said it, as demo/chain.sh does); the
    // computer lets it in, as io pair does
    const making = io(["join", "--relay", origin, "--box", id, "--name", "laptop"]), lines = making.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    while (!text.split("\n").slice(0, -1).some((l) => l.startsWith("io-let5."))) {
      const { value, done } = await lines.read();
      assert(!done, `the device said its enrollment note: ${text}`);
      text += value;
    }
    making.kill();
    await Promise.all([making.status, lines.cancel(), making.stderr.cancel()]);
    const note = text.split("\n").find((l) => l.startsWith("io-let5."))!, letting = decodeLetNote(note);
    letting.token.fill(0);
    const [m, n] = pipePair();
    void box.serve(n, { console: true });
    const computer = await Client.open(m, { ...context(id, root), me: root, box: { id, key: daemon.pub }, name: "this computer", own: true });
    await doorClient(sock).bootstrap(note, await sign(root, "bootstrap let", utf8.encode(note)));
    await computer.addDevice({ sign: b64(letting.public.sign), agree: b64(letting.public.agree) }, letting.label);
    computer.close();
    // let in, it joins: and nothing of the vault's offer is held to its own clock
    const joined = await said(io(["join", "--relay", origin, "--box", id, "--name", "laptop"]));
    assertEquals([joined.code, joined.text.includes(`Joined box ${id}.`)], [0, true], joined.text);
    // it talks: its client, level with the door, gives the door its vault secret by the door's time, and says nothing of
    // an offer that ran out, nor of a vault it opened (the vault was open)
    const fp = await fpOf((await importSecret(JSON.parse(await Deno.readTextFile(`${home}/device.json`)).key)).pub);
    chat = io(["chat"], "piped");
    for (let i = 0; !(await readState<{ wraps: { deviceFp: string }[] }>(`${dir}/door/vault.json`))?.wraps.some((w) => w.deviceFp === fp); i++) {
      assert(i < 400, "the door holds the device's copy of the vault's key");
      await new Promise((r) => setTimeout(r, 50));
    }
    // and it lets a phone in by a note with 45 seconds left by the door's time, which its own clock says ran out 45
    // seconds ago
    const phone = await generate(), token = random(32);
    const pairing = encodeLetNote({ target: hex(unb64(id, SIZE.id)), requestId: random(32), expires: Date.now() + 45_000, label: "phone", public: publicBytes(phone.pub), token });
    token.fill(0);
    const typing = chat.stdin.getWriter();
    await typing.write(utf8.encode(`/pair ${pairing}\n`));
    for (let i = 0; (await door.reading()).roster.devices.size < 2; i++) {
      assert(i < 400, "the phone is let in");
      await new Promise((r) => setTimeout(r, 50));
    }
    await typing.write(utf8.encode("/quit\n"));
    await typing.close();
    const talked = await said(chat);
    assert(!/expired|opened its secrets|^\s*! /m.test(talked.text), talked.text);
  } finally {
    try {
      chat?.kill();
    } catch { /* it ended */ }
    link.stop();
    box.close();
    stop.abort();
    await http.shutdown();
    door.close();
    await logs.close();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
