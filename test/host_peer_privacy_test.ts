// Zero-root cross-platform host-peer privacy & unix:// local model gateway tests:
// 1. Process hardening (prctl PR_SET_DUMPABLE=0 on Linux blocks same-UID /proc/<pid>/{environ,mem}, graceful degrade without FFI)
// 2. Encrypted conversation journal (io journal 6): disk opacity, tamper/swap rejection, torn tail, live v5->v6 upgrade,
//    Vault journalKey rotation survival, zero-on-lock, and full reboot + reconnect unlock E2E
// 3. Authenticated door.sock IPC (per-boot token blocks rogue same-UID callers while permitting root.key-signed CLI ops)
// 4. Local unix:// model endpoints through Gateway probe, point, setProfiles, Model.env, and Studio
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { b64, hash2, random, unb64 } from "../src/core/bytes.ts";
import { type BoxAddress, pipePair } from "../src/core/channel.ts";
import { takeEnvSecret, zeroBytes } from "../src/core/harden.ts";
import { type BoxPublic, certify, fpOf, generate, sign } from "../src/core/keys.ts";
import { MODEL_AS, MODEL_URL, parseUnixModelUrl, statement } from "../src/core/log.ts";
import { normalizeProviderInput } from "../src/core/studio.ts";
import { SIZE } from "../src/core/suite.ts";
import { answerVault, forgetText } from "../src/core/vault.ts";
import { Follower, isEncryptedJournal, Journal, JournalLocked, readJournal, RECORD_OVERHEAD, scan } from "../src/box/journal.ts";
import { Logs } from "../src/box/logs.ts";
import { BoxServer } from "../src/box/box.ts";
import { Client, Read } from "../src/core/client.ts";
import { doorClient, readLine, serveDoor, serveLines, writeLine } from "../src/door/socket.ts";
import { Door } from "../src/exec/door.ts";
import { Keeper } from "../src/exec/secrets.ts";
import { Vault } from "../src/exec/vault.ts";
import { hostLabel, isLocalEndpoint } from "../src/exec/studio.ts";
import { Gateway } from "../src/net/gateway.ts";
import { provision } from "./boxworld.ts";
import { doorKey, provisionDoor } from "./doorworld.ts";
import { computer, context, newBox } from "./world.ts";

const opts = { sanitizeOps: false, sanitizeResources: false };
const repo = Deno.realPathSync(new URL("..", import.meta.url).pathname);

// ---- Pillar 1: Zero-root cross-platform process hardening ----

Deno.test("harden: zeroBytes zeroes buffers in place and takeEnvSecret reads once then deletes", () => {
  const a = new Uint8Array([1, 2, 3, 4]);
  const b = new Uint8Array([9, 8, 7]);
  zeroBytes(a, undefined, null, b);
  assertEquals([...a], [0, 0, 0, 0]);
  assertEquals([...b], [0, 0, 0]);

  const name = `IO_TEST_SECRET_${crypto.randomUUID().replaceAll("-", "")}`;
  Deno.env.set(name, "ephemeral-secret-value");
  assertEquals(takeEnvSecret(name), "ephemeral-secret-value");
  assertEquals(Deno.env.get(name), undefined);
  assertEquals(takeEnvSecret(name), undefined);
});

Deno.test("harden: without --allow-ffi hardenProcess degrades cleanly without throwing", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-h0-" });
  const script = `${dir}/probe.ts`;
  try {
    await Deno.writeTextFile(
      script,
      `import { hardenProcess } from "${repo}/src/core/harden.ts"; console.log(JSON.stringify(hardenProcess()));\n`,
    );
    const out = await new Deno.Command(Deno.execPath(), {
      args: ["run", "--quiet", `--allow-read=${repo},${dir}`, script],
      cwd: repo,
      env: { ...(Deno.env.get("DENO_DIR") ? { DENO_DIR: Deno.env.get("DENO_DIR")! } : {}), PATH: "/usr/bin:/bin" },
      clearEnv: true,
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert(out.success, new TextDecoder().decode(out.stderr));
    const res = JSON.parse(new TextDecoder().decode(out.stdout).trim()) as { ok: boolean; mechanism: string };
    assertEquals(res.ok, false);
    assertEquals(res.mechanism, "unavailable");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test({
  name: "harden: on Linux with --allow-ffi, PR_SET_DUMPABLE=0 blocks same-UID reads of /proc/<pid>/environ and /proc/<pid>/mem",
  ignore: Deno.build.os !== "linux",
  ...opts,
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "io-h1-" });
    const hardenedScript = `${dir}/hardened.ts`;
    const controlScript = `${dir}/control.ts`;
    await Deno.writeTextFile(
      hardenedScript,
      `import { hardenProcess, takeEnvSecret } from "${repo}/src/core/harden.ts";
       const r = hardenProcess();
       const tok = takeEnvSecret("IO_PEER_SECRET");
       let ffiRevoked = false;
       try {
         Deno.dlopen("libc.so.6", { getpid: { parameters: [], result: "i32" } }).close();
       } catch (e) {
         ffiRevoked = e instanceof Deno.errors.NotCapable;
       }
       console.log(JSON.stringify({ r, ffiRevoked, got: tok === "top-secret-peer-token", after: Deno.env.get("IO_PEER_SECRET") ?? null }));
       await new Promise((res) => setTimeout(res, 30_000));\n`,
    );
    await Deno.writeTextFile(
      controlScript,
      `console.log("ready"); await new Promise((res) => setTimeout(res, 30_000));\n`,
    );
    const spawnChild = (script: string) =>
      new Deno.Command(Deno.execPath(), {
        args: ["run", "--quiet", "--no-prompt", `--allow-read=${repo},${dir}`, "--allow-ffi", "--allow-env", script],
        cwd: repo,
        env: {
          ...(Deno.env.get("DENO_DIR") ? { DENO_DIR: Deno.env.get("DENO_DIR")! } : {}),
          PATH: "/usr/bin:/bin",
          DENO_NO_PROMPT: "1",
          IO_PEER_SECRET: "top-secret-peer-token",
        },
        clearEnv: true,
        stdout: "piped",
        stderr: "piped",
      }).spawn();
    const readFirstLine = async (child: Deno.ChildProcess) => {
      const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
      let buf = "";
      while (!buf.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
      }
      reader.releaseLock();
      return buf.split("\n")[0];
    };
    const peerRead = (path: string) =>
      new Deno.Command("/bin/sh", {
        args: ["-c", `exec cat ${path}`],
        clearEnv: true,
        env: { PATH: "/usr/bin:/bin" },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
    const control = spawnChild(controlScript);
    const child = spawnChild(hardenedScript);
    try {
      assertEquals(await readFirstLine(control), "ready");
      const parsed = JSON.parse(await readFirstLine(child)) as { r: { ok: boolean; mechanism: string }; ffiRevoked: boolean; got: boolean; after: string | null };
      assertEquals(parsed.r.ok, true);
      assertEquals(parsed.r.mechanism, "prctl(PR_SET_DUMPABLE=0)");
      assertEquals(parsed.ffiRevoked, true, "hardenProcess must revoke FFI permission immediately after prctl");
      assertEquals(parsed.got, true);
      assertEquals(parsed.after, null);

      // Positive control: an unhardened same-UID child exposes IO_PEER_SECRET via /proc/<pid>/environ.
      const ctrlEnv = await peerRead(`/proc/${control.pid}/environ`);
      assert(ctrlEnv.success && new TextDecoder("latin1").decode(ctrlEnv.stdout).includes("top-secret-peer-token"), "control child /proc/<pid>/environ should be readable by same-UID peer");

      // Hardened child: same-UID peer MUST be denied by the Linux kernel on both /proc/<pid>/environ and /proc/<pid>/mem.
      const hardEnv = await peerRead(`/proc/${child.pid}/environ`);
      assert(!hardEnv.success && !new TextDecoder("latin1").decode(hardEnv.stdout).includes("top-secret-peer-token"), "hardened child /proc/<pid>/environ must be blocked by kernel");
      assert(/permission denied/i.test(new TextDecoder().decode(hardEnv.stderr)), `expected kernel Permission denied on environ: ${new TextDecoder().decode(hardEnv.stderr)}`);

      const hardMem = await peerRead(`/proc/${child.pid}/mem`);
      assert(!hardMem.success, "hardened child /proc/<pid>/mem must be blocked by kernel");
      assert(/permission denied/i.test(new TextDecoder().decode(hardMem.stderr)), `expected kernel Permission denied on mem: ${new TextDecoder().decode(hardMem.stderr)}`);
    } finally {
      for (const c of [control, child]) {
        try {
          c.kill("SIGKILL");
        } catch { /* exited */ }
        await c.status.catch(() => {});
      }
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "harden: CloudHypervisor.check /dev/kvm probe works even after hardenProcess revokes --allow-ffi",
  ignore: Deno.build.os !== "linux",
  fn: async () => {
    const kvmProbe = await new Deno.Command("/bin/sh", {
      args: ["-c", "test -r /dev/kvm && test -w /dev/kvm"],
      stdin: "null", stdout: "null", stderr: "null",
    }).output();
    if (!kvmProbe.success) return; // skip when host lacks accessible /dev/kvm
    const dir = await Deno.makeTempDir({ prefix: "io-kvm-harden-" });
    const repo = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
    try {
      const script = `${dir}/probe.ts`;
      await Deno.writeTextFile(
        script,
        `import { hardenProcess } from "${repo}/src/core/harden.ts";
import { CloudHypervisor } from "${repo}/src/door/workspace/cloud-hypervisor.ts";
hardenProcess();
try {
  await CloudHypervisor.check({ tools: { net: "/nonexistent/io-net", scope: "/nonexistent/io-scope" }, scratch: "${dir}/s" });
} catch (e) {
  console.log((e as Error).message);
}
`,
      );
      const out = await new Deno.Command(Deno.execPath(), {
        args: ["run", "--quiet", "--no-prompt", "--allow-all", script],
        stdout: "piped",
        stderr: "piped",
      }).output();
      assert(out.success, new TextDecoder().decode(out.stderr));
      const msg = new TextDecoder().decode(out.stdout);
      assert(!msg.includes("has no /dev/kvm"), `KVM probe misreported missing /dev/kvm after hardenProcess(): ${msg}`);
      assert(!msg.includes("not yours to open"), `KVM probe misreported denied /dev/kvm after hardenProcess(): ${msg}`);
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test("serveLines: works under exact --allow-net=unix:<path>,unix:<path>.tmp and exact-only fallback", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-unix-perm-" });
  const repo = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
  try {
    const sock = `${dir}/door.sock`;
    const script = `${dir}/listen.ts`;
    await Deno.writeTextFile(
      script,
      `import { serveLines } from "${repo}/src/door/socket.ts";
const ac = new AbortController();
await serveLines(${JSON.stringify(sock)}, 0o600, async () => ({ ok: true }), {
  listening: () => { console.log("LISTENING"); ac.abort(); },
  signal: ac.signal,
});
`,
    );
    for (const allowNet of [`unix:${sock},unix:${sock}.tmp`, `unix:${sock}`]) {
      const out = await new Deno.Command(Deno.execPath(), {
        args: ["run", "--quiet", "--no-prompt", `--config=${repo}/deno.json`, `--allow-read=${repo},${dir}`, `--allow-write=${dir}`, `--allow-net=${allowNet}`, script],
        stdout: "piped",
        stderr: "piped",
      }).output();
      assert(out.success, `${allowNet} failed: ${new TextDecoder().decode(out.stderr)}`);
      assert(new TextDecoder().decode(out.stdout).includes("LISTENING"), `${allowNet} did not listen`);
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("serveLines: cleans up stale .tmp socket, refuses non-socket/symlink, and refuses active .tmp listener", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-stale-tmp-" });
  const ok = () => Promise.resolve({ ok: true });
  try {
    const sock = `${dir}/door.sock`;
    const tmp = `${sock}.tmp`;

    // 1. Stale .tmp Unix socket left behind by a crash (subprocess exits without close) is cleaned up and replaced cleanly.
    const crash = await new Deno.Command(Deno.execPath(), {
      args: ["eval", "--quiet", "Deno.listen({ transport: 'unix', path: Deno.args[0] }); Deno.exit(0);", tmp],
      stdin: "null",
      stdout: "null",
      stderr: "piped",
    }).output();
    assert(crash.success, new TextDecoder().decode(crash.stderr));
    assert((await Deno.lstat(tmp)).isSocket);
    const ac1 = new AbortController();
    let listened = false;
    await serveLines(sock, 0o600, ok, {
      listening: () => {
        listened = true;
        ac1.abort();
      },
      signal: ac1.signal,
    });
    assert(listened, "serveLines should recover when a stale .tmp socket exists");
    assert((await assertRejects(() => Deno.lstat(tmp))) instanceof Deno.errors.NotFound);

    // 2. Regular file at .tmp is refused and NOT deleted.
    await Deno.writeTextFile(tmp, "keep-me");
    await assertRejects(() => serveLines(sock, 0o600, ok), "refusing to replace non-socket");
    assertEquals(await Deno.readTextFile(tmp), "keep-me");
    await Deno.remove(tmp);

    // 3. Symlink at .tmp is refused and NOT deleted.
    const victim = `${dir}/victim.txt`;
    await Deno.writeTextFile(victim, "untouched");
    await Deno.symlink(victim, tmp);
    await assertRejects(() => serveLines(sock, 0o600, ok), "refusing to replace non-socket");
    assert((await Deno.lstat(tmp)).isSymlink);
    assertEquals(await Deno.readTextFile(victim), "untouched");
    await Deno.remove(tmp);

    // 4. Live listener actively bound to .tmp is refused and NOT unlinked.
    const active = Deno.listen({ transport: "unix", path: tmp });
    try {
      await assertRejects(() => serveLines(sock, 0o600, ok), "socket already in use");
      assert((await Deno.lstat(tmp)).isSocket);
    } finally {
      active.close();
      await Deno.remove(tmp).catch(() => {});
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test({
  name: "harden: readProcFile reads /proc after hardenProcess revokes --allow-ffi",
  ignore: Deno.build.os !== "linux",
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "io-proc-harden-" });
    const repo = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
    try {
      const script = `${dir}/proc_probe.ts`;
      await Deno.writeTextFile(
        script,
        `import { hardenProcess } from "${repo}/src/core/harden.ts";
import { readProcFile } from "${repo}/src/door/workspace/cloud-hypervisor.ts";
hardenProcess();
let directBlocked = false;
try {
  await Deno.readTextFile("/proc/self/comm");
} catch (e) {
  directBlocked = e instanceof Deno.errors.NotCapable;
}
const viaHelper = (await readProcFile("/proc/self/comm")).trim();
console.log(JSON.stringify({ directBlocked, viaHelper }));
`,
      );
      const out = await new Deno.Command(Deno.execPath(), {
        args: ["run", "--quiet", "--no-prompt", `--config=${repo}/deno.json`, "--allow-all", script],
        stdout: "piped",
        stderr: "piped",
      }).output();
      assert(out.success, new TextDecoder().decode(out.stderr));
      const res = JSON.parse(new TextDecoder().decode(out.stdout).trim()) as { directBlocked: boolean; viaHelper: string };
      assertEquals(res.directBlocked, true, "expected Deno.readTextFile(/proc/self/comm) to throw NotCapable after hardenProcess");
      assert(res.viaHelper.length > 0, "readProcFile should still read /proc via cat fallback after hardenProcess");
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// ---- Pillar 2: Encrypted conversation journal (io journal 6) + Vault + Zero-on-Lock ----

Deno.test("journal6: encrypts records opaquely on disk, rejects missing/wrong keys, detects bit flips & swaps, recovers torn tails", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-j6-" });
  const path = `${dir}/chat.log`;
  const key = random(SIZE.secret);
  const wrongKey = random(SIZE.secret);
  const secretPhrase = "TOP_SECRET_ALPHA_PIPELINE_TOKEN_987654";
  try {
    const j = await Journal.open(path, { key });
    assertEquals(j.encrypted, true);
    await j.append(`record-0:${secretPhrase}`);
    await j.append("record-1:second-confidential-entry");
    j.close();

    assertEquals(await isEncryptedJournal(path), true);

    // Disk opacity: plaintext MUST NOT appear anywhere in raw bytes on disk.
    const raw = await Deno.readFile(path);
    const rawText = new TextDecoder("latin1").decode(raw);
    assert(!rawText.includes(secretPhrase), "plaintext leaked onto disk in io journal 6");
    assert(!rawText.includes("second-confidential-entry"), "second record plaintext leaked onto disk");

    // Missing key throws JournalLocked.
    assert((await assertRejects(() => Journal.open(path), "locked")) instanceof JournalLocked);
    assert((await assertRejects(() => readJournal(path), "locked")) instanceof JournalLocked);
    const lockedFollower = new Follower(path);
    assert((await assertRejects(() => lockedFollower.more(), "locked")) instanceof JournalLocked);
    assertEquals(lockedFollower.broken, false, "locked journal should not permanently break follower");

    // Supplying the key unlocks the same follower and reads all records.
    lockedFollower.setKey(key);
    assertEquals(await lockedFollower.more(), [`record-0:${secretPhrase}`, "record-1:second-confidential-entry"]);
    lockedFollower.close();

    // Wrong key fails authentication (damaged).
    await assertRejects(() => readJournal(path, { key: wrongKey }), "damaged");

    // A complete final frame with a bad checksum is damage, even when the ciphertext still authenticates.
    // Header is 45 bytes ("io journal 7\n" + 32-byte salt).
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const len0 = view.getUint32(45);
    const frame0End = 45 + RECORD_OVERHEAD + len0;
    const checksum = frame0End + 8, payload = frame0End + RECORD_OVERHEAD;
    assertEquals(raw.subarray(checksum, payload), await hash2(raw.subarray(payload)));
    const badChecksum = raw.slice();
    badChecksum[checksum] ^= 1;
    assertEquals((await scan(badChecksum, true, { key })).damaged, true);

    const tampered = raw.slice();
    tampered[payload + SIZE.secret] ^= 1; // first ciphertext byte after recSalt
    const scanBit = await scan(tampered, true, { key });
    assertEquals(scanBit.damaged, true, "checksum mismatch at EOF must not be treated as a torn append");
    assertEquals(scanBit.records, [`record-0:${secretPhrase}`]);

    // Pass the outer checksum with the same modified body. The AEAD tags must still fail.
    tampered.set(await hash2(tampered.subarray(payload)), checksum);
    const scanAuth = await scan(tampered, true, { key });
    assertEquals(scanAuth.damaged, true, "unauthenticated ciphertext must be damage even with a valid checksum");
    assertEquals(scanAuth.records, scanBit.records);

    // Record-order swap (swapping record 0 and record 1 whole frames) is rejected by per-seq AD binding!
    const frame0 = raw.subarray(45, frame0End);
    const frame1 = raw.subarray(frame0End);
    const swapped = new Uint8Array(raw.length);
    swapped.set(raw.subarray(0, 45), 0);
    swapped.set(frame1, 45);
    swapped.set(frame0, 45 + frame1.length);
    const scanSwapped = await scan(swapped, true, { key });
    assertEquals(scanSwapped.damaged, true, "swapping two valid encrypted records must fail seq-bound AD check");

    // Torn tail: appending partial garbage bytes after valid encrypted records is cleanly truncated on reopen.
    const tornBytes = new Uint8Array(raw.length + 17);
    tornBytes.set(raw, 0);
    tornBytes.set(new Uint8Array(17).fill(0xaa), raw.length);
    await Deno.writeFile(path, tornBytes);
    const reopened = await Journal.open(path, { key });
    assertEquals(reopened.records, [`record-0:${secretPhrase}`, "record-1:second-confidential-entry"]);
    await reopened.append("record-2:after-recovery");
    reopened.close();
    assertEquals(await readJournal(path, { key }), [`record-0:${secretPhrase}`, "record-1:second-confidential-entry", "record-2:after-recovery"]);
  } finally {
    key.fill(0);
    wrongKey.fill(0);
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("journal6: Follower handles live v5->v6 encryption upgrade and rejects history alteration during upgrade", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-mig-" });
  const key = random(SIZE.secret);
  try {
    const root = await generate({ extractable: true });
    const daemon = await generate({ extractable: true });
    const pub: BoxPublic = { root: root.pub, key: daemon.pub, cert: await certify(root, daemon.pub) };
    const logs = await Logs.create(dir, pub);
    const dev = await generate();
    const add = await statement(root, root.id, { type: "device.add", key: dev.pub, name: "Laptop", after: logs.roster.after });
    await logs.append("box", { kind: "computer" }, add.text, add.sig);
    await logs.write({ kind: "you", device: dev.id }, { type: "say", text: "plaintext-before-upgrade" });

    const follower = new Follower(`${dir}/chat.log`);
    assertEquals((await follower.more()).length, 1);

    // Upgrade chat.log live from v5 to v6 while follower already advanced past byte 0.
    follower.setKey(key);
    await logs.unlockChat(key, { migrateV5: true });
    assertEquals(logs.chatEncrypted, true);
    assertEquals(await isEncryptedJournal(`${dir}/chat.log`), true);

    await logs.write({ kind: "you", device: dev.id }, { type: "say", text: "ciphertext-after-upgrade" });
    const added = await follower.more();
    assertEquals(added.length, 1);
    assert(added[0].includes("ciphertext-after-upgrade"));
    follower.close();
    await logs.close();

    // Tamper test: a follower that read v5 record A MUST reject an upgrade to v6 containing record B instead of A.
    const dir2 = await Deno.makeTempDir({ prefix: "io-mig-bad-" });
    try {
      const j5 = await Journal.open(`${dir2}/chat.log`);
      await j5.append("entry-A");
      j5.close();
      const f2 = new Follower(`${dir2}/chat.log`);
      assertEquals(await f2.more(), ["entry-A"]);
      f2.setKey(key);

      // Replace v5 with v6 holding tampered entry-B.
      const j6 = await Journal.open(`${dir2}/chat.log.tmp`, { key });
      await j6.append("entry-B-tampered");
      j6.close();
      await Deno.rename(`${dir2}/chat.log.tmp`, `${dir2}/chat.log`);
      await assertRejects(() => f2.more(), "history changed during encryption upgrade");
      assertEquals(f2.broken, true);
      f2.close();
    } finally {
      await Deno.remove(dir2, { recursive: true }).catch(() => {});
    }
  } finally {
    key.fill(0);
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("vault: journalKey persists across DEK rotation (device removal) and Vault.lock() zeroes RAM state", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-vj-" });
  try {
    const root = await generate({ extractable: true });
    const dev1 = await generate(), dev2 = await generate();
    const fp1 = unb64(await fpOf(dev1.pub), SIZE.hash), fp2 = unb64(await fpOf(dev2.pub), SIZE.hash);
    const doorD1 = random(SIZE.hash), vaultV1 = random(SIZE.secret);
    const doorD2 = random(SIZE.hash), vaultV2 = random(SIZE.secret);
    const bootId = random(SIZE.id);
    const path = `${dir}/vault.json`;

    const v1 = await Vault.open({ path, boxId: root.id, root, bootId });
    // Before any device wrap exists, ensureJournalKey refuses so key cannot be orphaned.
    await assertRejects(() => v1.ensureJournalKey(), "register a device vault secret");

    // Register dev1 and dev2 wraps.
    const req1 = await v1.request(dev1.id, fp1, doorD1);
    assert(req1 !== "open");
    const grant1 = await answerVault(dev1, root.pub, doorD1, vaultV1, req1);
    assert(grant1);
    await v1.unlock(dev1.id, dev1.pub, grant1, doorD1);

    const req2 = await v1.request(dev2.id, fp2, doorD2);
    assert(req2 !== "open");
    const grant2 = await answerVault(dev2, root.pub, doorD2, vaultV2, req2);
    assert(grant2);
    await v1.unlock(dev2.id, dev2.pub, grant2, doorD2);

    const jk1 = await v1.ensureJournalKey();
    assertEquals(jk1.length, SIZE.secret);

    // Removing dev2 triggers full vault DEK rotation: journalKey MUST survive untouched!
    await v1.review(new Map([[dev1.id, dev1.pub]]));
    const jkAfterRotate = v1.journalKey();
    assert(jkAfterRotate && b64(jkAfterRotate) === b64(jk1), "journalKey must survive vault DEK rotation");

    // Zero-on-lock: lock() clears key & decrypted state in memory.
    await v1.lock();
    assertEquals(v1.locked, true);
    assertEquals(v1.journalKey(), undefined);
    await assertRejects(() => v1.ensureJournalKey(), "locked");

    // Unlocking again with surviving dev1 restores the exact same journalKey!
    const req1b = await v1.request(dev1.id, fp1, doorD1);
    assert(req1b !== "open");
    const grant1b = await answerVault(dev1, root.pub, doorD1, vaultV1, req1b);
    assert(grant1b);
    await v1.unlock(dev1.id, dev1.pub, grant1b, doorD1);
    const jkRestored = await v1.ensureJournalKey();
    assertEquals(b64(jkRestored), b64(jk1));
    jk1.fill(0);
    jkAfterRotate.fill(0);
    jkRestored.fill(0);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

// ---- Pillar 3: Authenticated door.sock IPC ----

Deno.test("door.sock: per-boot authToken blocks rogue same-UID callers while allowing authenticated daemon & root-signed CLI ops", opts, async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-auth-" });
  const stop = new AbortController();
  try {
    const root = await generate({ extractable: true });
    const daemon = await generate({ extractable: true });
    const pub: BoxPublic = { root: root.pub, key: daemon.pub, cert: await certify(root, daemon.pub) };
    await Deno.mkdir(`${dir}/box`, { recursive: true });
    await Deno.mkdir(`${dir}/door`, { recursive: true });
    await (await Logs.create(`${dir}/box`, pub)).close();

    const door = await Door.open({ logs: `${dir}/box`, own: `${dir}/door`, boxId: root.id, root: root.pub, key: root });
    const vault = await Vault.open({ path: `${dir}/door/vault.json`, boxId: root.id, root, bootId: door.bootId });
    const keeper = await Keeper.open({ key: root, boxId: root.id, store: vault, reading: () => door.reading(), authority: door.authority });
    const sock = `${dir}/door.sock`;
    const authToken = b64(random(32));

    const ready = Promise.withResolvers<void>();
    const serving = serveDoor(door, sock, {}, ready.resolve, stop.signal, { keeper }, { authToken });
    // A failed bind must fail this test without leaving an unhandled rejection in the rest of the suite.
    await Promise.race([ready.promise, serving]).catch((err) => {
      door.close();
      throw err;
    });

    // 1. Rogue unauthenticated caller (no token) is rejected across all sensitive RPCs.
    const unauth = doorClient(sock);
    await assertRejects(() => unauth.checkpoint("n1"), "unauthorized door socket caller");
    await assertRejects(() => unauth.secrets("n2"), "unauthorized door socket caller");
    await assertRejects(() => unauth.journalFileKey!(b64(random(32)), 7), "unauthorized door socket caller");

    // 1b. Authenticated caller requesting unsalted master journalkey is refused (master K_j never leaves Door).
    const rawKeyConn = await Deno.connect({ transport: "unix", path: sock });
    try {
      await writeLine(rawKeyConn, { auth: authToken, journalkey: true });
      const ans = JSON.parse(await readLine(rawKeyConn));
      assertEquals(ans.refused, "a file salt is required");
    } finally {
      rawKeyConn.close();
    }

    // 2. Caller with wrong token is rejected.
    const wrong = doorClient(sock, { authToken: b64(random(32)) });
    await assertRejects(() => wrong.checkpoint("n3"), "unauthorized door socket caller");

    // 3. Compound smuggling (root-signed key mixed with another RPC) is rejected.
    const conn = await Deno.connect({ transport: "unix", path: sock });
    try {
      await writeLine(conn, { vaultforget: { vault: vault.id, sig: "x" }, checkpoint: true });
      const ans = JSON.parse(await readLine(conn));
      assertEquals(ans.refused, "unauthorized door socket caller");
    } finally {
      conn.close();
    }

    // 4. Authenticated daemon client succeeds on checkpoint, secrets, and follow.
    const authed = doorClient(sock, { authToken });
    const cp = await authed.checkpoint("goodnonce");
    assertEquals(cp.nonce, "goodnonce");
    const sec = await authed.secrets("secnonce");
    assert(sec.text.includes("secnonce"));

    // 5. Host CLI root.key-signed vaultForget STILL succeeds without authToken!
    const sig = await sign(root, "vault", forgetText(root.id, vault.id));
    await unauth.vaultForget(vault.id, sig);

    stop.abort();
    await serving;
    door.close();
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

// ---- End-to-end reboot & reconnect unlock with encrypted chat.log + authenticated door.sock ----

Deno.test("e2e privacy: chat.log encrypts on first device unlock, stays opaque across reboot, and unlocks seamlessly on reconnect", opts, async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-e2e-priv-" });
  const keys = await newBox();
  const addr: BoxAddress = { id: keys.id, key: keys.daemon.pub };
  const dev = await generate({ extractable: true });
  const vaultSecretV = random(SIZE.secret);
  const confidential = "CONFIDENTIAL_DATA_PIPELINE_SECRET_XYZZY";

  await Deno.mkdir(`${dir}/box`, { recursive: true });
  await Deno.mkdir(`${dir}/door`, { recursive: true });
  const initLogs = await Logs.create(`${dir}/box`, keys.pub);
  const addDev = await statement(keys.root, keys.id, { type: "device.add", key: dev.pub, name: "Workstation", after: initLogs.roster.after });
  await initLogs.append("box", computer, addDev.text, addDev.sig);
  await initLogs.close();

  await provision(`${dir}/box`, keys.id, dev);
  await provisionDoor(`${dir}/door`, keys.root, dev);

  const startBoot = async (authToken: string) => {
    const stopDoor = new AbortController();
    const sock = `${dir}/door.sock`;
    const door = await Door.open({ logs: `${dir}/box`, own: `${dir}/door`, boxId: keys.id, root: keys.pub.root, key: keys.root });
    const vault = await Vault.open({ path: `${dir}/door/vault.json`, boxId: keys.id, root: keys.root, bootId: door.bootId });
    const keeper = await Keeper.open({ key: keys.root, boxId: keys.id, store: vault, reading: () => door.reading(), authority: door.authority });
    keeper.opened(async () => {
      const k = await keeper.journalKey().catch(() => undefined);
      if (k) {
        door.setChatKey(k);
        k.fill(0);
        await door.review().catch(() => {});
      }
    });
    const ready = Promise.withResolvers<void>();
    const serving = serveDoor(door, sock, {}, ready.resolve, stopDoor.signal, { keeper }, { authToken });
    await Promise.race([ready.promise, serving]).catch((err) => {
      door.close();
      throw err;
    });

    const logs = await Logs.open(`${dir}/box`, keys.id, undefined, { allowLockedChat: true });
    const box = new BoxServer(keys.daemon, logs, doorClient(sock, { authToken }));
    await box.start();
    return {
      door,
      vault,
      keeper,
      logs,
      box,
      close: async () => {
        box.close();
        await logs.close();
        await keeper.lock();
        stopDoor.abort();
        await serving;
        door.close();
      },
    };
  };

  try {
    // Boot 1: connect device -> auto-registers vault wrap -> chat.log upgrades to io journal 6 -> write confidential message.
    const boot1 = await startBoot(b64(random(32)));
    const read1 = await Read.none(keys.id);
    let savedRead: Read;
    let savedSeen: ReturnType<Client["heads"]>;
    let savedChatLen = 0;
    try {
      const [pClient, pBox] = pipePair();
      const serve1 = boot1.box.serve(pBox, { console: false });
      const vaultOpened = Promise.withResolvers<void>();
      const client1 = await Client.open(
        pClient,
        { ...context(addr.id, dev), me: dev, box: addr, doorKeyD: doorKey(dev), vaultSecretV, name: "Workstation", read: read1 },
        { vault: () => vaultOpened.resolve() },
      );
      await client1.attest();
      await vaultOpened.promise;
      // Wait briefly for BoxServer's #syncChatKey() v5->v6 upgrade to complete.
      for (let i = 0; i < 60 && !boot1.logs.chatEncrypted; i++) await new Promise((r) => setTimeout(r, 25));
      assertEquals(boot1.logs.chatEncrypted, true, "chat.log should auto-upgrade to io journal 6 once vault is openable");

      await client1.say(confidential);
      assertEquals(await isEncryptedJournal(`${dir}/box/chat.log`), true);
      const rawDisk = new TextDecoder("latin1").decode(await Deno.readFile(`${dir}/box/chat.log`));
      assert(!rawDisk.includes(confidential), "confidential chat message must never appear in plaintext on disk");

      savedRead = read1.copy();
      savedSeen = client1.heads();
      client1.close();
      await serve1;
    } finally {
      await boot1.close();
      savedChatLen = boot1.logs.length("chat");
    }

    // Boot 2 (simulated reboot): vault is LOCKED, chat.log is LOCKED, cached-history device reconnects and unlocks seamlessly!
    const boot2 = await startBoot(b64(random(32)));
    try {
      assertEquals(boot2.vault.locked, true, "vault must start locked after reboot");
      assertEquals(boot2.logs.chatLocked, true, "encrypted chat.log must start locked before device unlocks vault");

      const [pClient2, pBox2] = pipePair();
      const serve2 = boot2.box.serve(pBox2, { console: false });
      const client2 = await Client.open(
        pClient2,
        { ...context(addr.id, dev), me: dev, box: addr, doorKeyD: doorKey(dev), vaultSecretV, name: "Workstation", read: savedRead, seen: savedSeen },
      );
      assertEquals(boot2.vault.locked, false, "device reconnect must unlock vault during chat sync");
      assertEquals(boot2.logs.chatLocked, false, "chat.log must be unlocked once device connects");
      assertEquals(client2.entries.chat.length, savedChatLen);
      assert(client2.entries.chat.some((e) => e.body.type === "say" && e.body.text === confidential));
      assert(!client2.entries.chat.some((e) => e.body.type === "say" && e.body.text.includes("could not be read back")), "sealed owed.json must decrypt cleanly across reboot");

      // Post a second message after reboot unlock and verify it is also encrypted on disk.
      const secondSecret = "POST_REBOOT_CONFIDENTIAL_LINE_42";
      await client2.say(secondSecret);
      const rawAfter = new TextDecoder("latin1").decode(await Deno.readFile(`${dir}/box/chat.log`));
      assert(!rawAfter.includes(secondSecret), "post-reboot chat message must stay encrypted on disk");
      assertEquals(boot2.logs.length("chat"), savedChatLen + 1);

      client2.close();
      await serve2;
    } finally {
      await boot2.close();
    }
  } finally {
    vaultSecretV.fill(0);
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

// ---- Pillar 4: unix:// local model gateway endpoints ----

Deno.test("unix model url: strict validator accepts valid paths and rejects traversal, double slashes, and >107-byte paths", () => {
  assertEquals(parseUnixModelUrl("unix:///run/ganymede/ganymede.sock"), { socket: "/run/ganymede/ganymede.sock", path: "" });
  assertEquals(parseUnixModelUrl("unix:///run/ganymede/ganymede.sock:/v1"), { socket: "/run/ganymede/ganymede.sock", path: "/v1" });
  assert(MODEL_URL.test("unix:///run/ganymede/ganymede.sock"));
  assert(MODEL_URL.test("unix:///run/ganymede/ganymede.sock:/v1"));
  assert(MODEL_AS.test("unix"));
  assertEquals(isLocalEndpoint("unix:///run/ganymede/ganymede.sock", "unix"), true);
  assert(hostLabel("unix:///run/ganymede/ganymede.sock").includes("ganymede.sock"));

  // Reject unsafe unix:// URLs.
  for (const bad of [
    "unix:///tmp/../etc/passwd",
    "unix:///tmp//double.sock",
    "unix:///tmp/a%2fb.sock",
    "unix:///tmp/a.sock?x=1",
    `unix:///${"a".repeat(108)}.sock`,
    "unix:///tmp/a.sock:/../escape",
  ]) {
    assertEquals(parseUnixModelUrl(bad), undefined, `expected invalid unix url: ${bad}`);
  }
  const prov = normalizeProviderInput({ label: "Ganymede", url: "unix:///run/ganymede/ganymede.sock:/v1", as: "unix" });
  assertEquals(prov.url, "unix:///run/ganymede/ganymede.sock:/v1");
  assertEquals(prov.as, "unix");
});

Deno.test("unix model gateway: probe, point, and setProfiles forward OpenAI HTTP traffic over a named local Unix domain socket", opts, async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-unix-gw-" });
  const modelsDir = `${dir}/models`;
  const sock = `${modelsDir}/ganymede.sock`;
  const priv = `${dir}/priv`;
  await Deno.mkdir(priv, { recursive: true, mode: 0o700 });
  await Deno.mkdir(modelsDir, { recursive: true, mode: 0o700 });
  const seenHosts: string[] = [];
  const seenPaths: string[] = [];
  const startServer = () => Deno.serve(
    { path: sock, onListen: () => {} },
    (req) => {
      seenHosts.push(req.headers.get("host") ?? "");
      const u = new URL(req.url);
      seenPaths.push(u.pathname);
      if (u.pathname === "/v1/models") {
        return Response.json({ data: [{ id: "deepseek-4.1-1214", max_model_len: 262144 }] });
      }
      if (u.pathname === "/v1/chat/completions") {
        return Response.json({ id: "cmpl-unix-1", choices: [{ message: { role: "assistant", content: "ok-over-unix" } }] });
      }
      return new Response("not found", { status: 404 });
    },
  );
  const gw = new Gateway({ private: priv, modelsDir, words: ["AAAAAAAAAAAAAAAAAAAAAA"] });
  let server: ReturnType<typeof startServer> | undefined;
  try {
    server = startServer();
    await gw.start();
    const url = "unix://ganymede";

    // 1. Probe over named Unix socket discovers models and pins as: "unix" with Host: localhost.
    const probed = await gw.probe({ url });
    assert(!("error" in probed), "error" in probed ? probed.error : "");
    assertEquals(probed.status, 200);
    assertEquals(probed.as, "unix");
    assertEquals(probed.count, 1);
    assertEquals(probed.models[0].id, "deepseek-4.1-1214");
    assertEquals(probed.models[0].window, 262144);
    assertEquals(seenHosts[0], "localhost");

    // 2. Point & loopback model server forwards completions over named Unix socket.
    await gw.point({ url, as: "unix" });
    const port = gw.serveModelLoopback();
    const r1 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer AAAAAAAAAAAAAAAAAAAAAA", "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-4.1-1214", messages: [{ role: "user", content: "hi" }] }),
    });
    assertEquals(r1.status, 200);
    const j1 = await r1.json();
    assertEquals(j1.choices[0].message.content, "ok-over-unix");

    // 3. Multi-provider Studio profile routed by capability token over named Unix socket.
    const profTok = "BBBBBBBBBBBBBBBBBBBBBA";
    await gw.setProfiles([{ id: "ganymede", token: profTok, url: "unix://ganymede:/v1", as: "unix" }]);
    const r2 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${profTok}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-4.1-1214", messages: [] }),
    });
    assertEquals(r2.status, 200);
    const j2 = await r2.json();
    assertEquals(j2.id, "cmpl-unix-1");
    assert(seenHosts.every((h) => h === "localhost"));
    assert(seenPaths.includes("/v1/models") && seenPaths.includes("/v1/chat/completions"));
  } finally {
    await gw.close();
    await server?.shutdown();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
