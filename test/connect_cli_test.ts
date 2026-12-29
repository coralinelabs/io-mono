// The installed `io connect` command across all three handoff paths:
//   1. Interactive terminal (PTY): live review, pre-buffered stdin rejection, decline, --inspect, --approve still prompts.
//   2. Non-interactive agent shell (no PTY): read-only inspect by default, --approve <check code> required to enroll.
//   3. Real Door host-escalation E2E (Cora): refused under a timed window, allowed under explicit one-time "Run once".
import { assert, assertEquals } from "./assert.ts";
import { BoxServer } from "../src/box/box.ts";
import { streamPipe } from "../src/box/console.ts";
import { Logs } from "../src/box/logs.ts";
import { b64, hex, random, unb64, utf8 } from "../src/core/bytes.ts";
import { sealBrowserRequest } from "../src/core/connect.ts";
import { signGrant } from "../src/core/door_auth.ts";
import { exportSecret, generate, type Identity, publicBytes } from "../src/core/keys.ts";
import { signRunning, spell, statement } from "../src/core/log.ts";
import { encodeLetNote } from "../src/core/note.ts";
import { encodeSignedGrant, grantArgs } from "../src/core/wire.ts";
import { doorClient, serveDoor } from "../src/door/socket.ts";
import { clock, Door, type Signed } from "../src/exec/door.ts";
import { replaceFile } from "../src/exec/state.ts";
import { doorKey, setDoorKey } from "./boxworld.ts";
import { lead, newBox, TEST_CONSOLE_KEY, you } from "./world.ts";

const repo = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const opts = { sanitizeResources: false, sanitizeOps: false };

async function setupInstalledBox() {
  const home = await Deno.makeTempDir({ prefix: "io-connect-" }), D = `${home}/.io`, M = `${D}/m`;
  const [{ root, daemon, pub, id }, first] = await Promise.all([newBox(), generate()]);
  const sock = `${M}/run/door.sock`, path = `${M}/box/console.sock`, stop = new AbortController();
  await Deno.mkdir(D);
  for (const sub of ["bin", "m", "m/run", "m/door", "m/box"]) await Deno.mkdir(`${D}/${sub}`);
  const relay = "https://io.example/relay", setup = { name: "mara", names: relay };
  const note = (device: Identity, label = "Chrome on Mac") => {
    const requestId = random(32), token = random(32);
    return encodeLetNote({
      target: hex(root.party.id), requestId, expires: Date.now() + 300_000,
      label, public: publicBytes(device.pub), token,
    });
  };
  const env = {
    PATH: "/usr/bin:/bin", HOME: home, IO_HOME: D, DENO: Deno.execPath(), DENO_NO_UPDATE_CHECK: "1",
    DENO_DIR: Deno.env.get("DENO_DIR") ?? `${Deno.env.get("HOME")}/.cache/deno`,
  };
  await Deno.symlink(repo, `${D}/app`);
  const source = await Deno.readTextFile(`${repo}/deploy/relay-cf/install.sh.in`);
  const wrapper = source.match(/^quoted\(\) \{.*?^chmod 700 "\$IO_HOME\/bin\/io"$/ms)?.[0];
  assert(wrapper);
  const built = await new Deno.Command("sh", { args: ["-c", wrapper], env, clearEnv: true }).output();
  assert(built.success);
  await replaceFile(`${M}/door/pin.json`, { box: id, root: root.pub, relay });
  await replaceFile(`${M}/setup.json`, setup);
  await replaceFile(`${M}/root.key`, exportSecret(root));
  await replaceFile(`${M}/box.pub`, pub);
  // The daemon's reported relay must never select the destination.
  await replaceFile(`${M}/box/config.json`, { box: id, pub, consoleKey: TEST_CONSOLE_KEY, relay: "https://daemon.example" });
  const logs = await Logs.create(`${M}/box`, pub);
  const door = await Door.open({ logs: `${M}/box`, own: `${M}/door`, boxId: id, root: pub.root, key: root });
  await new Promise<void>((up) => void serveDoor(door, sock, {}, up, stop.signal));
  const box = new BoxServer(daemon, logs, doorClient(sock), { consoleKey: TEST_CONSOLE_KEY });
  await box.start();
  const socket = Deno.listen({ transport: "unix", path });
  const serving = (async () => {
    for await (const conn of socket) await box.serve(streamPipe(conn), { console: true });
  })();
  const cleanup = async () => {
    socket.close();
    box.close();
    await serving;
    stop.abort();
    await door.shutdown();
    door.close();
    await logs.close();
    await Deno.remove(home, { recursive: true });
  };
  return { home, D, M, root, daemon, pub, id, first, relay, setup, note, env, logs, door, box, sock, cleanup };
}

Deno.test("io connect: interactive terminal review, non-TTY read-only inspect, and --approve verification", opts, async () => {
  if (Deno.build.os !== "linux" || Deno.uid() === 0 || !await Deno.stat("/usr/bin/script").then(() => true, () => false)) {
    return console.log("  (needs an ordinary Linux account and script for a pseudo-terminal)");
  }
  const t = await setupInstalledBox();
  const [next, agent1, agent2, agent3] = await Promise.all([generate(), generate(), generate(), generate()]);
  const { request, code } = await sealBrowserRequest(next, t.root.pub, t.setup.name, t.relay, t.note(next));
  const wrongCode = `${code[0] === "0" ? "1" : "0"}${code.slice(1)}`; // one character off
  const heredoc = (body: string) => `<<'IO_REQUEST'\n${body.match(/.{1,512}/g)!.join("\n")}\nIO_REQUEST\n`;
  const prompt = "allow access? [y/N]";

  const runPty = async (
    answer: string,
    o: { body?: string; flags?: string; queued?: boolean; changed?: boolean; append?: string } = {},
  ) => {
    const pasted = heredoc(o.body ?? request), flags = o.flags ? ` ${o.flags}` : "";
    await Deno.writeTextFile(`${t.D}/paste`, o.append
      ? `{ cat ${pasted}printf '${o.append}'\n} | ~/.io/bin/io connect${flags}\n`
      : `~/.io/bin/io connect${flags} ${pasted}`);
    const p = new Deno.Command("/usr/bin/script", {
      args: ["-qec", "sh ./paste", "/dev/null"], env: t.env, cwd: t.D, clearEnv: true, stdin: "piped", stdout: "piped", stderr: "inherit",
    }).spawn();
    const writer = p.stdin.getWriter();
    let text = "", sent = false;
    const timer = setTimeout(() => p.kill(), 45_000);
    try {
      if (o.queued) await writer.write(utf8.encode("y\n"));
      for await (const chunk of p.stdout.pipeThrough(new TextDecoderStream())) {
        text += chunk;
        if (!sent && text.includes(prompt)) {
          sent = true;
          if (o.changed) await replaceFile(`${t.M}/setup.json`, { ...t.setup, names: "https://different.example/relay" });
          await writer.write(utf8.encode(`${answer}\n`));
        }
      }
      const { success } = await p.status;
      assert(!/io-let5\.|io-connect1\./.test(text));
      return { success, text, sent };
    } finally {
      clearTimeout(timer);
      await writer.close().catch(() => {});
    }
  };

  const runPipe = async (body: string, flags = "") => {
    const cmd = `~/.io/bin/io connect${flags ? ` ${flags}` : ""} ${heredoc(body)}`;
    const out = await new Deno.Command("sh", {
      args: ["-c", cmd], env: t.env, cwd: t.D, clearEnv: true, stdin: "null", stdout: "piped", stderr: "piped",
    }).output();
    const stdout = new TextDecoder().decode(out.stdout), stderr = new TextDecoder().decode(out.stderr);
    assert(!/io-let5\.|io-connect1\./.test(stdout + stderr));
    return { success: out.success, stdout, stderr, text: stdout + stderr };
  };

  try {
    // 0-device box refuses `io connect` and directs to `io pair`.
    const empty = await runPty("y");
    assert(!empty.success && !empty.sent && empty.text.includes("first browser"), empty.text);

    // Bootstrap first device via `io pair`.
    const bootstrap = new Deno.Command(`${t.D}/bin/io`, {
      args: ["pair"], stdin: "piped", env: t.env, clearEnv: true, stdout: "piped", stderr: "piped",
    }).spawn();
    const bw = bootstrap.stdin.getWriter();
    await bw.write(utf8.encode(t.note(t.first) + "\n"));
    await bw.close();
    assert((await bootstrap.output()).success);
    assertEquals((await t.door.reading()).roster.devices.size, 1);

    // --- Non-TTY agent handoff (no controlling terminal) ---
    // Step 1: without --approve -> read-only inspect, exits 0, NEVER enrolls!
    const inspected = await runPipe(request);
    assert(inspected.success, inspected.text);
    assert(inspected.stdout.includes("mara.io.example") && inspected.stdout.includes("Chrome on Mac 2") &&
      inspected.stdout.includes(code) && inspected.stdout.includes("No access granted yet") &&
      inspected.stdout.includes(`--approve ${code}`), inspected.stdout);
    assertEquals((await t.door.reading()).roster.devices.size, 1);

    // Explicit --inspect on both non-TTY and PTY -> read-only inspect, never prompts or enrolls.
    const explicitInspect = await runPipe(request, "--inspect");
    assert(explicitInspect.success && explicitInspect.stdout.includes(code), explicitInspect.text);
    const ptyInspect = await runPty("y", { flags: "--inspect" });
    assert(ptyInspect.success && !ptyInspect.sent && ptyInspect.text.includes("No access granted yet"), ptyInspect.text);
    assertEquals((await t.door.reading()).roster.devices.size, 1);

    // Conflicting, invalid, or mismatched --approve values fail closed without enrolling.
    for (const badFlags of [`--approve ${wrongCode}`, "--approve abcdef", "--approve 482917", "--approve 482 917", `--approve ${code.slice(0, 17)}`,
      `--approve ${code.slice(0, 17).replaceAll("-", " ")}`, `--approve ${code.replaceAll("-", " ")} extra`, "--inspect --approve " + code, "--unknown"]) {
      const bad = await runPipe(request, badFlags);
      assert(!bad.success, `expected failure for ${badFlags}: ${bad.text}`);
    }
    assertEquals((await t.door.reading()).roster.devices.size, 1);

    // --- Interactive PTY security invariants ---
    for (const body of [request + "y", request + "X".repeat(33_025)]) {
      const extra = await runPty("y", { body });
      assert(!extra.success && !extra.sent, extra.text);
    }
    for (const append of ["y\\n", "\\0"]) {
      const extra = await runPty("y", { append });
      assert(!extra.success && !extra.sent, extra.text);
    }
    const queued = await runPty("", { queued: true });
    assert(!queued.success && !queued.sent, queued.text);

    // On a PTY, --approve <wrong> fails before prompt; --approve <correct> STILL prompts live [y/N] and respects decline!
    const ptyWrong = await runPty("y", { flags: `--approve ${wrongCode}` });
    assert(!ptyWrong.success && !ptyWrong.sent && ptyWrong.text.includes("does not match"), ptyWrong.text);
    const ptyApproveDeclined = await runPty("n", { flags: `--approve ${code}` });
    assert(!ptyApproveDeclined.success && ptyApproveDeclined.sent && ptyApproveDeclined.text.includes("declined"), ptyApproveDeclined.text);

    const no = await runPty("");
    assert(!no.success && no.sent && no.text.includes("declined"), no.text);
    assert(no.text.includes("approve actions"));
    assert(no.text.includes(code) && no.text.includes("Chrome on Mac 2") && no.text.includes("mara.io.example"), no.text);
    const changed = await runPty("y", { changed: true });
    assert(!changed.success && changed.sent, changed.text);
    const wrong = await runPty("y");
    assert(!wrong.success && !wrong.sent, wrong.text);
    assertEquals((await t.door.reading()).roster.devices.size, 1);

    // Live TTY approval succeeds, and replay is rejected.
    await replaceFile(`${t.M}/setup.json`, t.setup);
    const yes = await runPty("y");
    assert(yes.success && yes.sent && yes.text.includes("Access granted"), yes.text);
    const replay = await runPty("y");
    assert(!replay.success && !replay.sent && replay.text.includes("already used"), replay.text);

    // Non-TTY Step 2 with verified --approve (run together in lowercase, four unquoted groups, and as printed) all enroll cleanly!
    const [r1, r2, r3] = await Promise.all([
      sealBrowserRequest(agent1, t.root.pub, t.setup.name, t.relay, t.note(agent1, "Firefox on Linux")),
      sealBrowserRequest(agent2, t.root.pub, t.setup.name, t.relay, t.note(agent2, "Safari on Mac")),
      sealBrowserRequest(agent3, t.root.pub, t.setup.name, t.relay, t.note(agent3, "Edge on Windows")),
    ]);
    const ok1 = await runPipe(r1.request, `--approve ${r1.code.replaceAll("-", "").toLowerCase()}`);
    assert(ok1.success && ok1.stdout.includes("Access granted"), ok1.text);
    const ok2 = await runPipe(r2.request, `--approve ${r2.code.replaceAll("-", " ")}`); // four unquoted words!
    assert(ok2.success && ok2.stdout.includes("Access granted"), ok2.text);
    const ok3 = await runPipe(r3.request, `--approve ${r3.code}`);
    assert(ok3.success && ok3.stdout.includes("Access granted"), ok3.text);

    const roster = (await t.door.reading()).roster;
    assertEquals(roster.devices.size, 5);
    assertEquals(roster.devices.get(t.first.id)?.name, "Chrome on Mac");
    assertEquals(roster.devices.get(next.id)?.name, "Chrome on Mac 2");
    assertEquals(roster.devices.get(agent1.id)?.name, "Firefox on Linux");
    assertEquals(roster.devices.get(agent2.id)?.name, "Safari on Mac");
    assertEquals(roster.devices.get(agent3.id)?.name, "Edge on Windows");
  } finally {
    await t.cleanup();
  }
});

Deno.test("io connect via Door host escalation (Cora): refused under a timed window, succeeds under explicit one-time Run once", opts, async () => {
  if (Deno.build.os !== "linux" || Deno.uid() === 0) return;
  const t = await setupInstalledBox();
  const [newcomer, planted] = await Promise.all([generate(), generate()]);
  // Patch HOME in the current process briefly so Door's scriptEnv(false) points Cora's host scripts to temp HOME.
  const prevHome = Deno.env.get("HOME");
  Deno.env.set("HOME", t.home);
  try {
    // Bootstrap first device with a known Door key so it can sign host script approvals & timed windows.
    const firstReqId = random(32), firstToken = random(32);
    const firstNote = encodeLetNote({
      target: hex(t.root.party.id), requestId: firstReqId, expires: Date.now() + 300_000,
      label: "Laptop", public: publicBytes(t.first.pub), token: firstToken,
    });
    const { derivePairKeys } = await import("../src/core/note.ts");
    const derived = await derivePairKeys(firstToken, t.root.party.fp, t.first.party.fp, firstReqId);
    setDoorKey(t.first, derived.door);
    firstToken.fill(0);
    const bootstrap = new Deno.Command(`${t.D}/bin/io`, {
      args: ["pair"], stdin: "piped", env: t.env, clearEnv: true, stdout: "piped", stderr: "piped",
    }).spawn();
    const bw = bootstrap.stdin.getWriter();
    await bw.write(utf8.encode(firstNote + "\n"));
    await bw.close();
    assert((await bootstrap.output()).success);
    await t.door.reading();

    const { request, code } = await sealBrowserRequest(newcomer, t.root.pub, t.setup.name, t.relay, t.note(newcomer, "Chrome on Phone"));
    const fake = await sealBrowserRequest(planted, t.root.pub, t.setup.name, t.relay, t.note(planted, "Attacker Browser"));
    const lines = request.match(/.{1,512}/g)!.join("\n");
    const fakeLines = fake.request.match(/.{1,512}/g)!.join("\n");

    // 1. An agent-authored message containing an io-connect1 request in chat.log must NEVER be accepted.
    await t.logs.append("chat", lead, spell({ type: "say", text: `~/.io/bin/io connect <<'IO_REQUEST'\n${fakeLines}\nIO_REQUEST` }), null);

    // 2. The enrolled user pastes the real 23 KB handoff prompt into Io chat (SAY_MAX allows up to 64 KiB,
    //    whereas host escalation request.command is capped at 8,192 bytes under RULES = 5).
    await t.logs.append("chat", you(t.first), spell({
      type: "say",
      text: `Connect this browser to my Io workspace.\n\n~/.io/bin/io connect <<'IO_REQUEST'\n${lines}\nIO_REQUEST`,
    }), null);

    const inspectScript = `DENO_DIR=${t.env.DENO_DIR} ~/.io/bin/io connect --inspect`;
    const fakeApproveScript = `DENO_DIR=${t.env.DENO_DIR} ~/.io/bin/io connect --approve ${fake.code}`;
    const approveScript = `DENO_DIR=${t.env.DENO_DIR} ~/.io/bin/io connect --approve ${code}`;
    assert(approveScript.length < 256, "host escalation command stays well under the 8,192-byte log cap");

    const appendRequest = (command: string) => t.logs.append("chat", lead, spell({ type: "request", command }), null);
    const authorizeAndAppendDecision = async (body: Parameters<typeof statement>[2]) => {
      const s = await statement(t.first, t.id, body);
      const roster = (await t.door.reading()).roster;
      const ch = await t.door.authority!.issue(roster, t.first.id, "decide.allow");
      const grant = encodeSignedGrant(await signGrant(t.first.party, doorKey(t.first), {
        action: ch.action, boxFp: t.root.party.fp, argsDigest: await grantArgs("decide.allow", utf8.encode(s.text)),
        rosterHead: unb64(roster.after), challenge: unb64(ch.challenge), bootId: unb64(ch.bootId), expiresMs: ch.expiresMs,
      }));
      await t.door.authority!.authorize(roster, t.first.id, s.text, s.sig, grant);
      await t.logs.append("box", you(t.first), s.text, s.sig);
    };
    const runDoorScript = async (reqHash: string) => {
      let off = () => {};
      const done = new Promise<Signed>((resolve) => {
        off = t.door.follow((s) => {
          const b = JSON.parse(s.text);
          if (b.type === "result" && b.request === reqHash) resolve(s);
        });
      });
      try {
        const begun = await t.door.run(reqHash);
        assert("started" in begun);
        return JSON.parse((await done).text) as { outcome: string; exit?: number; output?: string };
      } finally {
        off();
      }
    };
    const runOnce = async (command: string) => {
      const req = await appendRequest(command);
      const time = await signRunning(t.root, t.id, b64(t.door.bootId), clock.up());
      await authorizeAndAppendDecision({ type: "decide", request: req.hash, run: true, at: Date.now(), time });
      return await runDoorScript(req.hash);
    };

    // Step 1 via Cora: read-only --inspect finds the user's request (ignoring the agent-planted one) and does NOT enroll.
    const insp = await runOnce(inspectScript);
    assertEquals(insp.outcome, "ran", insp.output);
    assert(insp.output?.includes("mara.io.example") && insp.output.includes("Chrome on Phone") &&
      insp.output.includes(code) && insp.output.includes("No access granted yet"), insp.output);
    assertEquals((await t.door.reading()).roster.devices.size, 1);

    // Agent-planted request in chat.log cannot be approved even with its exact check code.
    const fakeRes = await runOnce(fakeApproveScript);
    assertEquals(fakeRes.outcome, "failed", fakeRes.output);
    assert(fakeRes.output?.includes("No recent browser request"), fakeRes.output);
    assertEquals((await t.door.reading()).roster.devices.size, 1);

    // Under a 60-minute timed host window, Cora running `--approve <code>` is REFUSED by Door!
    const opener = await appendRequest("echo open");
    const now = Date.now(), winTime = await signRunning(t.root, t.id, b64(t.door.bootId), clock.up());
    await authorizeAndAppendDecision({
      type: "decide", request: opener.hash, run: true, at: now, time: winTime,
      grant: { level: "you", until: now + 60 * 60_000, after: opener.hash, list: t.logs.roster.after },
    });
    assertEquals((await runDoorScript(opener.hash)).outcome, "ran");

    const viaWindow = await appendRequest(approveScript);
    const windowResult = await runDoorScript(viaWindow.hash);
    assertEquals(windowResult.outcome, "failed", windowResult.output);
    assert(windowResult.output?.includes("timed script window"), windowResult.output);
    assertEquals((await t.door.reading()).roster.devices.size, 1);

    // End the timed window, then approve the exact same short command with explicit one-time "Run once" -> SUCCEEDS!
    const rev = await statement(t.first, t.id, { type: "revoke", request: opener.hash });
    await t.logs.append("box", you(t.first), rev.text, rev.sig);
    await t.door.reading();

    const runOnceResult = await runOnce(approveScript);
    assertEquals(runOnceResult.outcome, "ran", runOnceResult.output);
    assert(runOnceResult.output?.includes("Access granted"), runOnceResult.output);

    const roster = (await t.door.reading()).roster;
    assertEquals(roster.devices.size, 2);
    assertEquals(roster.devices.get(newcomer.id)?.name, "Chrome on Phone");
  } finally {
    if (prevHome === undefined) Deno.env.delete("HOME");
    else Deno.env.set("HOME", prevHome);
    await t.cleanup();
  }
});
