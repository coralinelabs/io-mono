// The workspace as a machine (SPEC §12): the seed volume the door writes, and a machine started in the wall; and the
// desktop in one, kept from every user of the machine but its own.
// The machine's tests need /dev/kvm and the machine's files (tools/vm-fetch.sh <folder>, named by IO_VM or `vm` in the
// repository): where either is missing they are skipped, and say so. One machine serves all of them.
import { assert, assertEquals } from "./assert.ts";
import { fat, seed } from "../src/door/workspace/seed.ts";
import { limits, monitorApi } from "../src/door/workspace/cloud-hypervisor.ts";
import { openWorkspace } from "../src/door/workspace/index.ts";
import { DESKTOP, desktopFolders, desktopNeeds, desktopService } from "../src/door/desktop.ts";
import { runWith } from "../src/exec/secrets.ts";
import { Tasks } from "../src/exec/tasks.ts";
import { start } from "./delegateworld.ts";
import { request } from "node:http";

const dec = new TextDecoder();

Deno.test("vm: the seed is a FAT12 volume labelled CIDATA that holds its three files under their long names, whole", () => {
  const img = seed("test-instance", "version: 2\nethernets: {}\n# 10.0.2.100/24\n"), v = new DataView(img.buffer);
  assertEquals(img.length, 4096 * 512);
  assertEquals([v.getUint16(11, true), img[13], v.getUint16(14, true), img[16], v.getUint16(19, true), img[510], img[511]], [512, 1, 1, 2, 4096, 0x55, 0xaa]);
  assertEquals(dec.decode(img.subarray(43, 54)), "CIDATA     ");
  assertEquals(dec.decode(img.subarray(54, 62)), "FAT12   ");
  const fatSectors = v.getUint16(22, true), root = (1 + 2 * fatSectors) * 512, first = root + 224 * 32;
  // the root folder, read as a system reads it: long-name pieces before each entry, held to its checksum
  const next = (n: number) => {
    const o = 512 + n + (n >> 1), w = img[o] | img[o + 1] << 8;
    return n & 1 ? w >> 4 : w & 0xfff;
  };
  const found: Record<string, string> = {};
  let long: number[] = [], sum = -1;
  for (let at = root; at < first && img[at]; at += 32) {
    if (img[at + 11] === 0x0f) {
      const piece = [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30].map((o) => v.getUint16(at + o, true));
      long = [...piece, ...long], sum = img[at + 13];
      continue;
    }
    if (img[at + 11] & 0x08) continue; // (the label)
    let s = 0;
    for (let i = 0; i < 11; i++) s = (((s & 1) << 7) + (s >> 1) + img[at + i]) & 0xff;
    assertEquals(s, sum, "a long name belongs to the entry after it");
    const name = String.fromCharCode(...long.slice(0, long.indexOf(0) < 0 ? long.length : long.indexOf(0)));
    const size = v.getUint32(at + 28, true), parts: Uint8Array[] = [];
    for (let c = v.getUint16(at + 26, true), left = size; left > 0; c = next(c), left -= 512) parts.push(img.subarray(first + (c - 2) * 512, first + (c - 2) * 512 + Math.min(512, left)));
    found[name] = dec.decode(new Uint8Array(parts.flatMap((p) => [...p])));
    long = [], sum = -1;
  }
  assertEquals(Object.keys(found).sort(), ["meta-data", "network-config", "user-data"]);
  assert(found["user-data"].startsWith("#cloud-config\n") && found["user-data"].includes("io-guest.service"));
  // Io's agent is put there and started before the machine's network is set up: all of the seed's work is cloud-init's
  // first stage's (which is before the network), the agent's unit waits for no network and for nothing behind one,
  // and cloud-init's last word is that it is off for good
  assert(/^dsmode: local$/m.test(found["meta-data"]), found["meta-data"]);
  const early = found["user-data"].slice(found["user-data"].indexOf("\nbootcmd:\n"), found["user-data"].indexOf("\nruncmd:\n"));
  assert(early.includes("DefaultDependencies=no") && early.includes("RequiresMountsFor=/opt/io") && /systemctl start --no-block io-guest\.service/.test(early), found["user-data"].slice(-1500));
  assert(!/network-online|sysinit\.target|basic\.target|After=.*network/.test(early), early);
  assert(found["user-data"].trimEnd().endsWith("runcmd:\n  - [touch, /etc/cloud/cloud-init.disabled]") && !found["user-data"].includes("write_files"), found["user-data"].slice(-300));
  assert(found["meta-data"].includes("instance-id: test-instance"));
  assert(found["network-config"].includes("10.0.2.100/24"));
  // the same input, the same bytes; and what does not fit is said, not cut
  assertEquals(seed("test-instance", "version: 2\nethernets: {}\n# 10.0.2.100/24\n"), img);
  // (a workspace whose backend gives it no network card is told of no network at all)
  assert(!new TextDecoder().decode(seed("test-instance")).includes("network-config"));
  // (a name, a shell and an id go into the first-start instructions as they are: none of them can be a line of those)
  const refused = (make: () => unknown) => {
    try {
      make();
    } catch {
      return true;
    }
    return false;
  };
  for (const hostname of ["a\nruncmd:\n  - [id]", "a: b", "", "-a", "a.b", "x".repeat(64)]) assert(refused(() => seed("test-instance", undefined, { hostname })), hostname);
  for (const shell of ["/bin/sh\nsudo: ALL", "bin/sh", "/bin/sh -c x", "/"]) assert(refused(() => seed("test-instance", undefined, { shell })), shell);
  for (const id of ["a\nlocal-hostname: b", "", "a b"]) assert(refused(() => seed(id)), id);
  assert(new TextDecoder().decode(seed("test-instance", undefined, { hostname: "node-7", shell: "/usr/bin/zsh" })).includes("hostname: node-7\n"));
  let said = "";
  try {
    fat("CIDATA", { big: new Uint8Array(3 << 20) });
  } catch (e) {
    said = (e as Error).message;
  }
  assertEquals(said, "the seed volume is full");
});

Deno.test("vm: a machine's measures are half the computer's, up to the most, unless the box says otherwise", () => {
  const l = limits();
  assert(l.cpus >= 1 && l.cpus <= 4 && l.memory >= 2 ** 30 && l.memory <= 8 * 2 ** 30 && l.disk === 64 * 2 ** 30);
  assertEquals(limits({ cpus: 2, memory: 2 ** 31, disk: 16 * 2 ** 30 }), { cpus: 2, memory: 2 ** 31, disk: 16 * 2 ** 30 });
  for (const bad of [{ cpus: 0 }, { memory: 1000 }, { disk: 2 ** 30 }, { cpus: 1.5 }]) {
    let refused = false;
    try {
      limits(bad);
    } catch {
      refused = true;
    }
    assert(refused, JSON.stringify(bad));
  }
});

const kit = Deno.env.get("IO_VM") ?? new URL("../vm", import.meta.url).pathname;
/** Io's command for the agents beside the person's own, as the door puts it into the workspace, with the two files it shares. */
const agentFiles = Object.fromEntries(["agent.ts", "env.ts", "lines.ts", "io-agent"].map((n) => [n, new URL(`../src/inside/${n}`, import.meta.url).pathname]));
const tool = (n: string) => new URL(`../tools/${n}`, import.meta.url).pathname;
// (asked of the shell: the runtime opens no device for a program that is not given leave for everything)
const able = (await new Deno.Command("/bin/sh", { args: ["-c", "test -r /dev/kvm && test -w /dev/kvm"] }).output()).success &&
  await Deno.stat(`${kit}/image.raw`).then(() => true, () => false) && await Deno.stat(tool("io-net")).then(() => true, () => false);
if (!able) console.log(`vm: the machine's tests are skipped: they need /dev/kvm, the launchers in tools/, and the machine's files in ${kit} (tools/vm-fetch.sh)`);

/** What `ps` says of this computer's processes (the runtime reads nothing under /proc without leave for everything). */
const ps = async (...args: string[]) => dec.decode((await new Deno.Command("ps", { args, stdout: "piped", stderr: "null" }).output()).stdout);

/** The monitor of the machine whose folder is `dir`: the process under the container that was given that folder. */
async function monitorOf(dir: string): Promise<number> {
  const real = await Deno.realPath(dir);
  const procs = (await ps("-eo", "pid=,ppid=,args=")).split("\n").flatMap((l) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l);
    return m ? [{ pid: +m[1], ppid: +m[2], cmd: m[3] }] : [];
  });
  const under = (pid: number): number[] => [pid, ...procs.filter((p) => p.ppid === pid).flatMap((p) => under(p.pid))];
  const root = procs.find((p) => p.cmd.includes("bwrap") && p.cmd.includes(` ${real} /vm `));
  const vmm = root && under(root.pid).map((pid) => procs.find((p) => p.pid === pid)!).findLast((p) => p.cmd.startsWith("/opt/io/vmm "));
  if (!vmm) throw new Error("the machine's monitor was not found among this computer's processes");
  return vmm.pid;
}

Deno.test({
  name: "vm: when the computer runs short, the machine gives back the cache of a file it read through its balloon, and its programs go on running; when the computer has plenty again, the balloon goes back to nothing",
  ignore: !able,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const GIB = 2 ** 30, MIB = 2 ** 20, dir = await Deno.makeTempDir({ prefix: "io-vm-" });
    // This computer is others' as well: it is never left less than 8 GiB to spare here. The program that takes its
    // memory leaves it `leave` (it gives everything back at once, and ends, where it would leave less than `never`),
    // and the door's reserve is set so that the computer is then `short` of it. It has plenty again once that
    // program has ended (`plenty`, from what it had before that program).
    const never = 9 * GIB, leave = 10.5 * GIB, short = 3 * GIB, spare = { reserve: 0, plenty: 0 };
    const said: { at: number; line: string }[] = [];
    const vm = openWorkspace({
      dir: `${dir}/v`, network: `${dir}/n`, reach: `${dir}/r`, tools: { net: tool("io-net"), scope: tool("io-scope") }, kit,
      opt: { deno: Deno.execPath(), "guest.ts": new URL("../src/inside/guest.ts", import.meta.url).pathname }, limits: { cpus: 2, memory: 8 * GIB, disk: 12 * GIB },
      spare, said: (line) => void said.push({ at: Date.now(), line }),
    });
    let taker: Deno.ChildProcess | undefined, worker: ReturnType<ReturnType<typeof vm.as>["spawn"]> | undefined;
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const sh = async (user: string, script: string) => {
      const r = await vm.as(user).spawn(["/bin/sh", "-c", script]).output();
      return (dec.decode(r.stdout) + dec.decode(r.stderr)).trim();
    };
    try {
      await vm.start();
      const pid = await monitorOf(`${dir}/v`);
      /** What the monitor holds of the computer's memory now, in MiB. */
      const holds = async () => Math.round(+(await ps("-o", "rss=", "-p", String(pid))).trim() / 1024);
      const balloon = async () => {
        const i = JSON.parse((await monitorApi(`${dir}/v/run/api.sock`, "GET", "vm.info")).body);
        return (i.config.memory.size - i.memory_actual_size) / MIB;
      };
      // a program of the workspace's that holds 512 MiB and says so every half second, from before to after
      const beats: number[] = [];
      worker = vm.as("cora").spawn(["/usr/bin/python3", "-c", "import time\nb = bytearray(512 * 2**20)\nfor i in range(0, len(b), 4096): b[i] = 1\nwhile True:\n  print('on', flush=True)\n  time.sleep(0.5)\n"]);
      void (async () => {
        for await (const chunk of worker!.stdout.pipeThrough(new TextDecoderStream())) for (const _ of chunk.split("\n").filter(Boolean)) beats.push(Date.now());
      })().catch(() => {});
      // the workspace reads a file of 5 GiB, which its kernel keeps as its cache
      assertEquals(await sh("cora", "head -c 5G /dev/zero > /work/big && sync && echo written"), "written");
      await sh("root", "echo 3 > /proc/sys/vm/drop_caches");
      assertEquals(await sh("cora", "cat /work/big > /dev/null && echo read"), "read");
      await pause(10_000);
      const before = await holds(), had = Deno.systemMemoryInfo().available;
      assert(before > 5500, `the monitor holds ${before} MiB with a file of 5 GiB read`);
      if (had < leave + short + 2 * GIB) {
        console.log(`vm: the balloon was not measured: this computer has ${(had / GIB).toFixed(1)} GiB to spare, and the test leaves it 8 GiB and more at every moment`);
        return;
      }
      spare.reserve = leave + short;
      spare.plenty = had - GIB;
      // a program on the computer takes what leaves it `leave` to spare, and holds it; what the monitor holds, and
      // what the computer has to spare, are looked at every 250 ms from then on
      const seen: { at: number; holds: number; spare: number }[] = [], start0 = Date.now();
      let looking = true;
      const looked = (async () => {
        for (; looking; await pause(250)) seen.push({ at: Date.now(), holds: await holds(), spare: Deno.systemMemoryInfo().available });
      })();
      taker = new Deno.Command(Deno.execPath(), {
        args: ["run", "--quiet", "--allow-sys=systemMemoryInfo", new URL("./fixtures/takes_memory.ts", import.meta.url).pathname, String(had - leave), String(never), "240000"],
        stdout: "piped", stderr: "piped",
      }).spawn();
      const took = (await taker.stdout.pipeThrough(new TextDecoderStream()).getReader().read()).value ?? "";
      // (what it said on its error output is read only where it did not take what it was to take: it says it as it ends)
      if (!took.startsWith("holds ")) throw new Error(`the program on the computer said "${took.trim()}": ${await new Response(taker.stderr).text()}`);
      const held0 = Date.now();
      // the machine gives back its cache: what the monitor holds falls by what the computer missed (until the
      // balloon has not changed for 10 s, a minute at the most)
      const changed = () => Math.max(held0, ...said.filter((s) => / balloon /.test(s.line)).map((s) => s.at));
      while (Date.now() - changed() < 10_000 && Date.now() - held0 < 60_000) await pause(500);
      const given = await holds(), most = await balloon();
      assert(said.some((s) => s.at >= start0 && / balloon grows /.test(s.line)), `the balloon did not grow: ${said.map((s) => s.line).join("\n")}`);
      assert(before - given >= 2 * 1024, `the monitor held ${before} MiB before the computer was short, and ${given} MiB after (its balloon: ${most} MiB)`);
      // the program on the computer ends: once the computer has had plenty for 30 s, the balloon goes back to nothing
      try {
        taker.kill("SIGKILL");
      } catch { /* it had ended */ }
      const ended = await taker.status, end0 = Date.now();
      taker = undefined;
      assert(ended.code !== 3, "the program on the computer gave its memory back early: the computer had too little to spare");
      let empty = NaN;
      for (; Date.now() - end0 < 120_000 && isNaN(empty); await pause(500)) if (await balloon() === 0) empty = (Date.now() - end0) / 1000;
      looking = false;
      await looked;
      const lines = said.filter((s) => / balloon /.test(s.line));
      assert(!isNaN(empty), `the balloon was not empty 2 minutes after the computer had plenty again: ${lines.slice(-3).map((s) => s.line).join("\n")}`);
      assert(lines.at(-1)!.line.endsWith("to nothing, and the machine has its whole measure again"), lines.at(-1)!.line);
      // nothing in the workspace was ended, and its program went on all along
      const gaps = beats.filter((t) => t > start0 - 1000).map((t, i, a) => i ? t - a[i - 1] : 0);
      assert(beats.at(-1)! > Date.now() - 2000 && Math.max(...gaps) < 3000, `the workspace's program said nothing for ${Math.max(...gaps)} ms at once`);
      assertEquals(await sh("root", "grep '^oom_kill ' /proc/vmstat"), "oom_kill 0");
      // each change of the balloon is one line of the door's, and says how much, and why
      const changes = lines.filter((s) => / balloon (grows|shrinks) /.test(s.line));
      assert(changes.every((s) => /^door: the computer(?: has| has had|'s programs waited) .*: the workspace's machine's balloon (?:grows|shrinks) by [\d.]+ [MG]iB to /.test(s.line)), changes.map((s) => s.line).join("\n"));
      if (Deno.env.get("IO_TEST_SAY")) {
        // (times from when the computer was first seen short of its reserve)
        const short1 = seen.find((s) => s.spare < spare.reserve)?.at ?? NaN, from = (at: number) => ((at - short1) / 1000).toFixed(1);
        const fell = (by: number) => from(seen.find((s) => before - s.holds >= by)?.at ?? NaN);
        console.log(lines.map((s) => `  ${from(s.at)} s: ${s.line}`).join("\n"));
        console.log(
          `the monitor held ${before} MiB with a file of 5 GiB read; the computer had ${(had / GIB).toFixed(1)} GiB to spare, its reserve set at ${(spare.reserve / GIB).toFixed(1)} GiB and plenty at ${(spare.plenty / GIB).toFixed(1)}; ` +
            `a program on it took ${((had - leave) / GIB).toFixed(1)} GiB in ${((held0 - start0) / 1000).toFixed(1)} s; the computer was short ${((short1 - start0) / 1000).toFixed(1)} s after it started, and from then on the monitor held 1 GiB less after ${fell(1024)} s, 2 GiB less after ${fell(2048)} s, 3 GiB less after ${fell(3072)} s, ` +
            `and ${given} MiB once the balloon held still (${most} MiB); the computer had ${(Math.min(...seen.map((s) => s.spare)) / GIB).toFixed(1)} GiB to spare at the least; the balloon was empty ${empty} s after that program ended; ` +
            `the workspace's program said nothing for ${Math.max(...gaps)} ms at the most`,
        );
      }
    } finally {
      try {
        taker?.kill("SIGKILL");
      } catch { /* ended */ }
      try {
        worker?.kill("SIGKILL");
      } catch { /* ended */ }
      await vm.stop();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "vm: a machine in the wall: its users are apart, cora administers it, no link in the shared folder is followed, the secrets' port is cora's alone, and an agent she makes is a user of its own, told how it runs where it cannot change that, given of her environment only what she names, whose task runs as it and stops whole",
  ignore: !able,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "io-vm-" });
    const opt = {
      deno: Deno.execPath(), "guest.ts": new URL("../src/inside/guest.ts", import.meta.url).pathname,
      // (Io's command for the agents beside the person's own, with the two files it shares, and a stand-in agent's program)
      ...agentFiles,
      "fixtures/events.sh": new URL("./fixtures/agents/events.sh", import.meta.url).pathname,
    };
    const vm = openWorkspace({
      dir: `${dir}/v`, network: `${dir}/n`, reach: `${dir}/r`, tools: { net: tool("io-net"), scope: tool("io-scope") }, kit, opt,
      ways: { host: `${dir}/h.sock` }, limits: { cpus: 2, memory: 2 ** 31, disk: 8 * 2 ** 30 }, said: () => {},
    });
    // (a stand-in for the box's socket for the person's own agent: it says back what it is told, once)
    const box = Deno.listen({ transport: "unix", path: `${dir}/h.sock` });
    const heard: string[] = [];
    (async () => {
      for await (const c of box) {
        const buf = new Uint8Array(4096), n = await c.read(buf).catch(() => null);
        heard.push(dec.decode(buf.subarray(0, n ?? 0)).trim());
        await c.write(new TextEncoder().encode(`the box heard: ${heard.at(-1)}\n`)).catch(() => {});
        c.close();
      }
    })().catch(() => {});
    try {
      await vm.start();
      assertEquals(vm.health().state, "up");
      const sh = async (user: string, script: string, env: Record<string, string> = {}) => {
        const r = await vm.as(user).spawn(["/bin/sh", "-c", script], { env }).output();
        return { code: r.code, out: (dec.decode(r.stdout) + dec.decode(r.stderr)).trim() };
      };
      // who is who, and what each may do
      assertEquals((await sh("cora", "id -un; sudo -n id -un; sudo -n -u visits id -un")).out, "cora\nroot\nvisits");
      assertEquals((await sh("visits", "sudo -n true 2>&1; echo $?")).out.split("\n").pop(), "1");
      await sh("cora", "echo mine > /work/note; echo mine > ~/note");
      for (const user of ["visits", "guests", "desk"]) {
        const tried = await sh(user, "cat /work/note /home/cora/note; ls /work /home/cora /root");
        assert(tried.code !== 0 && !tried.out.includes("mine") && tried.out.includes("Permission denied"), `${user}: ${tried.out}`);
      }
      // a program's environment is its own: given whole, on no command line, and not another user's to see
      const kept = vm.as("cora").spawn(["/bin/sh", "-c", 'echo "$IO_TEST"; sleep 30'], { env: { IO_TEST: "a-value-of-coras" } });
      await new Promise((r) => setTimeout(r, 500));
      assert(!(await sh("visits", "ps -eo args; cat /proc/[0-9]*/environ 2> /dev/null | tr '\\0' '\\n'")).out.includes("a-value-of-coras"));
      assert(!(await sh("root", "ps -eo args")).out.includes("a-value-of-coras"));
      kept.kill("SIGKILL");
      assertEquals(dec.decode((await kept.output()).stdout).trim(), "a-value-of-coras");
      // the shared folder: every agent writes it, and a link in it leads nowhere, wherever it is and whoever follows it
      assertEquals((await sh("visits", "mkdir /shared/sub && echo theirs > /shared/sub/real && ln -s /work/note /shared/sub/link && ln -s /root /shared/top && echo ok")).out, "ok");
      for (const user of ["cora", "root"]) {
        const read = await sh(user, "cat /shared/sub/real; cat /shared/sub/link; ls /shared/top/; echo x > /shared/sub/link");
        assert(read.out.startsWith("theirs") && !read.out.includes("mine") && read.out.includes("Too many levels of symbolic links"), `${user}: ${read.out}`);
      }
      assertEquals((await sh("cora", "cat /work/note; echo theirs-too >> /shared/sub/real && cat /shared/sub/real | wc -l")).out, "mine\n2");
      assert((await sh("root", "findmnt -no OPTIONS /shared")).out.includes("nosymfollow"));
      // the gateway's port for bound secrets: cora's and root's to call, refused to the others by the machine itself
      // (the agents she sets up beside herself among them: below)
      const call = "python3 -c \"import socket;s=socket.socket();s.settimeout(3);s.connect(('10.0.2.2',81))\" 2>&1 | tail -n 1";
      for (const user of ["visits", "guests", "desk"]) assert((await sh(user, call)).out.includes("Permission denied"), user);
      assert(!(await sh("cora", call)).out.includes("Permission denied"));
      // ...and still when the machine's own network service has set the card up again (as it does when it is started
      // again, after an update of it, say): it leaves alone the rules it did not make
      const setUp = await sh("root", "for c in $(ls /sys/class/net | grep -v '^lo$'); do networkctl reconfigure \"$c\" || exit 1; done; for i in 1 2 3 4 5 6 7 8 9 10; do sleep 0.3; networkctl status 2> /dev/null | grep -q 'State: routable' && break; done; ip rule show | grep -c prohibit");
      assertEquals(setUp.out, "2", setUp.out);
      for (const user of ["visits", "guests", "desk"]) assert((await sh(user, call)).out.includes("Permission denied"), `${user}, after the card was set up again`);
      // The machine's card is not required for the machine to count as online: the image's own wait for its network
      // was not run at this start (a first start, which that wait would hold up as a whole), and Io's agent is
      // started after nothing that waits for a network
      assertEquals((await sh("root", "systemctl show -p ConditionResult --value systemd-networkd-wait-online.service; systemctl show -p DefaultDependencies --value io-guest.service")).out, "no\nno");
      assert(!/sysinit\.target|basic\.target|network/.test((await sh("root", "systemctl show -p After --value io-guest.service")).out));
      // The box's socket for the person's own agent: cora's programs reach it through a socket in the machine that
      // only cora can open, and the door carries the connection; nobody else opens that socket, and nothing in the
      // machine reaches the computer by itself (the machine's channel leads nowhere from inside).
      const unix = (path: string) => `python3 -c "import socket;s=socket.socket(socket.AF_UNIX);s.settimeout(5);s.connect('${path}');s.sendall(b'a line of coras\\n');print(s.recv(200).decode().strip())" 2>&1 | tail -n 1`;
      assertEquals((await sh("cora", unix("/run/io/host.sock"))).out, "the box heard: a line of coras");
      assertEquals(heard, ["a line of coras"]);
      for (const user of ["visits", "guests", "desk"]) assert((await sh(user, unix("/run/io/host.sock"))).out.includes("Permission denied"), user);
      const vsock = (cid: number, port: number, say: string) =>
        `python3 -c "import socket;s=socket.socket(40,socket.SOCK_STREAM);s.settimeout(4);s.connect((${cid},${port}));s.sendall(b'${say}\\n');print('answered:',s.recv(4000))" 2>&1 | tail -n 1`;
      const seen: string[] = [];
      const asRoot = '{\\"op\\":\\"run\\",\\"user\\":\\"root\\",\\"argv\\":[\\"/usr/bin/id\\"]}';
      for (const [cid, port] of [[2, 700], [2, 701], [2, 1], [1, 700], [3, 700]]) {
        // (a user's own try at the computer, at the box's sockets, and at Io's agent from inside: none is answered)
        const tried = (await sh("visits", vsock(cid, port, asRoot))).out;
        assert(!tried.includes("started") && !tried.includes("uid=0") && !tried.includes("the box heard"), `${cid}:${port} ${tried}`);
        assert(/Connection(Reset|Refused)Error|TimeoutError|timed out|OSError|answered: b''/.test(tried) && !/SyntaxError|NameError/.test(tried), `the try itself was made: ${cid}:${port} ${tried}`);
        seen.push(`${cid}:${port} ${tried.slice(0, 60)}`);
      }
      assertEquals(heard.length, 1, "nothing but cora's own line reached the box's socket");
      // Io's agent in the machine started again (as systemd does after a crash): the door listens to it again
      await sh("root", "systemctl --no-block restart io-guest.service");
      let again = "";
      for (let i = 0; i < 60 && again !== "the box heard: a line of coras"; i++) {
        await new Promise((r) => setTimeout(r, 500));
        again = (await sh("cora", unix("/run/io/host.sock"))).out;
      }
      assertEquals(again, "the box heard: a line of coras", "after the agent was started again");
      if (Deno.env.get("IO_TEST_SAY")) console.log(seen.join("\n"));
      // Every program of a user, ended at once (a stop of the person's own agent): one that runs, one that left its
      // session and its group behind, and one that keeps starting more; another user's go on, and so does what cora
      // started as root (root's, then).
      const forever = vm.as("cora").spawn(["/bin/sh", "-c", "sleep 600"]);
      await sh("cora", "setsid sh -c 'sleep 601 & sleep 602 &' < /dev/null > /dev/null 2>&1; sudo -n setsid sh -c 'sleep 603 &' < /dev/null > /dev/null 2>&1");
      const spawner = vm.as("cora").spawn(["/bin/sh", "-c", "while :; do sleep 604 & sleep 0.02; done"]);
      const visitors = vm.as("visits").spawn(["/bin/sh", "-c", "sleep 605"]);
      await new Promise((r) => setTimeout(r, 1000));
      const of = async (user: string) => (await sh("root", `ps -u ${user} -o args= | grep -c '^sleep 60' || true`)).out;
      assert(+await of("cora") >= 10, `cora's programs before: ${await of("cora")}`);
      assert(await vm.end("cora") >= 10, "it says how many there were");
      assertEquals((await sh("root", "ps -u cora -o pid= | wc -l")).out, "0", "no program of cora's is left");
      assertEquals((await forever.status).signal, "SIGKILL");
      assertEquals((await spawner.status).signal, "SIGKILL");
      assertEquals(await of("visits"), "1", "another user's program goes on");
      assert((await sh("root", "ps -u root -o args=")).out.includes("sleep 603"), "what cora started as root is root's");
      // (and cora starts programs again at once)
      assertEquals((await sh("cora", "id -un")).out, "cora");
      visitors.kill("SIGKILL");
      // the clock is the computer's
      const t = Date.now(), theirs = +(await sh("root", "date +%s%3N")).out;
      assert(Math.abs(theirs - t) < 5000, `the machine's clock is ${theirs - t} ms off`);

      // An agent beside the person's own (SPEC §13): cora makes it with Io's command, and it is a user of its own,
      // made right: its own number and group and the shared folder's, a home of its alone, no way to become anyone,
      // and an entry that is root's, which it reads and cannot change.
      const made = await sh("cora", "io-agent add helper");
      assert(made.code === 0 && made.out.includes("helper is an agent of its own") && made.out.includes("It has no model of yours"), made.out);
      const agents = (await sh("root", "getent group agents | cut -d: -f3")).out;
      assertEquals((await sh("root", "id helper; stat -c '%a %U' /home/helper; stat -c '%a %U %G' /var/lib/io-agents/helper /etc/io-agents/helper; cat /etc/io-agents/helper")).out,
        `uid=2000(helper) gid=2000(helper) groups=2000(helper),${agents}(agents)\n700 helper\n2750 helper cora\n640 root helper\n{}`);
      assert((await sh("cora", "io-agent add helper")).out.includes("there is an agent helper already"));
      const tried = await sh("helper", "cat /work/note /home/cora/note; ls /work /home/cora /root; sudo -n true 2>&1 && echo became-root");
      assert(tried.code !== 0 && !tried.out.includes("mine") && !tried.out.includes("became-root") && tried.out.includes("Permission denied"), tried.out);
      assertEquals((await sh("helper", "ps -eo user= | sort -u")).out, "helper", "it sees its own programs only");
      assertEquals((await sh("helper", "echo from-helper > /shared/from-helper && cat /shared/sub/real | head -n 1")).out, "theirs");
      // (the port of bound secrets is not the agents' to call: Io gives them no model of the person's, and no secret)
      assert((await sh("helper", call)).out.includes("Permission denied"));
      // How it is handed a task: said by cora with Io's command, and kept where only root writes. The agent reads its
      // own entry, and changes neither it nor another's
      const events = JSON.stringify({ protocol: "events", command: ["/bin/sh", "/opt/io/fixtures/events.sh"] });
      const set = await sh("cora", "io-agent set helper --protocol events -- /bin/sh /opt/io/fixtures/events.sh");
      assert(set.code === 0 && set.out.includes("helper is handed its tasks so: /bin/sh /opt/io/fixtures/events.sh (it is given the task in IO_TASK") && set.out.includes("It finds /bin/sh at /bin/sh."), set.out);
      assertEquals((await sh("helper", "cat /etc/io-agents/helper")).out, events);
      const changed = await sh("helper", `echo '{"protocol":"text","command":["id"]}' > /etc/io-agents/helper; touch /etc/io-agents/another; mv /etc/io-agents/helper /tmp/; rm -f /etc/io-agents/helper; cat /etc/io-agents/helper`);
      assert(changed.out.split("\n").filter((l) => l.includes("Permission denied")).length === 4 && changed.out.startsWith(`${events}\n`), changed.out);
      assertEquals((await sh("cora", "io-agent list")).out, "helper\tevents: /bin/sh /opt/io/fixtures/events.sh\tidle");
      const unset = await sh("cora", "io-agent set helper --protocol codex -- codex exec");
      assert(unset.code === 1 && unset.out.includes("io-agent set helper --protocol acp|events|text -- COMMAND"), unset.out);
      // The person's project is closed to it also when a task is handed it there: a program of it changes into its
      // folder as itself, so the kernel judges (root's change would take it past /work), and one it may not enter is
      // refused in words; and so for io-agent run --cwd (SPEC §13)
      await sh("cora", "mkdir -p /work/proj && echo coras-secret > /work/proj/notes.txt && chmod 755 /work/proj && chmod 644 /work/proj/notes.txt");
      const into = await vm.agent("helper").spawn(["/bin/sh", "-c", "pwd; cat notes.txt"], { cwd: "/work/proj" }).output();
      assertEquals([into.code, dec.decode(into.stdout).trim(), dec.decode(into.stderr).trim()], [126, "", "io: helper may not enter /work/proj"]);
      const viaCommand = await sh("cora", "io-agent run helper --cwd /work/proj -- cat notes.txt");
      assert(viaCommand.code !== 0 && !viaCommand.out.includes("coras-secret") && viaCommand.out.includes("helper may not enter /work/proj"), viaCommand.out);
      assertEquals((await sh("cora", "io-agent run helper --cwd /shared -- pwd")).out, "/shared");
      // A command run as it has its own environment and, of its caller's, only what is named (--env), and never a name
      // Io keeps for itself: the model's address and word are the caller's, and go to no agent. A name refused ends it
      // before anything runs. What the caller pipes in reaches it as it was.
      const coras = { IO_MODEL_URL: "http://10.0.2.2/v1", IO_MODEL_KEY: "coras-word", A_KEY: "sk-a-key", OTHER: "not named" };
      const given = await sh("cora", "io-agent run helper --env A_KEY --env NOT_THERE -- env | grep -v '^\\(PWD\\|OLDPWD\\|SHLVL\\|_\\)=' | sort", coras);
      assertEquals(given.out, "A_KEY=sk-a-key\nHOME=/home/helper\nLANG=C.UTF-8\nLOGNAME=helper\nPATH=/home/helper/.local/bin:/usr/local/bin:/usr/bin:/bin\nSHELL=/bin/bash\nUSER=helper");
      const refused = await sh("cora", "rm -f /tmp/ran; io-agent run helper --env IO_MODEL_KEY --env LD_PRELOAD -- touch /tmp/ran; echo exit $?; ls /tmp/ran 2>&1", coras);
      assert(refused.out.startsWith("exit 1\n") && refused.out.includes("io-agent: IO_MODEL_KEY, LD_PRELOAD: these names are the environment's own") && refused.out.includes("No such file"), refused.out);
      assertEquals((await sh("cora", "printf 'a secret\\nand more' | io-agent run helper -- sh -c 'cat > ~/piped; wc -c < ~/piped'")).out, "17");
      // A secret that run_with_secret hands a helper's login, as the door runs such a command (src/exec/secrets.ts:
      // as cora, the value in that command's environment and nowhere else): piped in, and named with --env. The helper
      // keeps it in its home, as its own login; what comes back has the value masked, as for any command with a secret.
      const value = "sk-live-0123456789abcdefXYZ";
      const withSecret = (command: string) => runWith((argv, env) => vm.as("cora").spawn(argv, { env }), { OPENAI_API_KEY: value }, { command, cwd: "/home/cora" });
      const piped = await withSecret("printenv OPENAI_API_KEY | io-agent run helper -- sh -c 'cat > ~/login-piped; echo stored $(cat ~/login-piped)'");
      assertEquals([piped.exit, piped.output.trim()], [0, "stored [OPENAI_API_KEY]"]);
      const named = await withSecret("io-agent run helper --env OPENAI_API_KEY -- sh -c 'printenv OPENAI_API_KEY > ~/login-named; env | grep -c \"^IO_\"; echo given $OPENAI_API_KEY'");
      assertEquals([named.exit, named.output.trim()], [0, "0\ngiven [OPENAI_API_KEY]"]);
      assertEquals((await sh("helper", "cat ~/login-piped ~/login-named")).out, `${value}\n${value}`);
      assert(!(await sh("visits", "cat /home/helper/login-named")).out.includes(value));
      // ...and its runner runs on the runtime's cache that root fills and no agent can write: one in its own home would
      // be its own to change, and with it the runner
      const cache = await vm.agent("helper").spawn(["/bin/sh", "-c", 'echo "$DENO_DIR"; stat -c "%U %a" "$DENO_DIR"; touch "$DENO_DIR/x" 2>&1 | grep -c "Permission denied"']).output();
      assertEquals(dec.decode(cache.stdout).trim(), "/var/cache/io-deno\nroot 755\n1");
      // (and a program of it that could set its own bits in the machine's temporary folder gains nothing by it)
      assert((await sh("root", "findmnt -no OPTIONS /var/tmp")).out.split(",").includes("nosuid"));
      // A task, as the door runs it: as that agent and as no other user; what its program printed read as its
      // protocol says into steps, its answer, its session and the file it wrote where it worked; all of it kept for
      // cora, and for no other agent.
      const no = await vm.agent("cora").spawn(["/usr/bin/id"]).output();
      assert(!no.success && dec.decode(no.stderr).includes("not an agent's user"), dec.decode(no.stderr));
      await sh("cora", "mkdir -p /shared/proj");
      const exec = ["/opt/io/deno", "run", "--quiet", "--no-config", "--allow-all", "/opt/io/agent.ts", "exec"];
      const ran = await vm.agent("helper").spawn(exec, { env: { IO_TASK: "say who you are", IO_RUN: "0123456789ab", NO_COLOR: "1" }, cwd: "/shared/proj" }).output();
      const told = dec.decode(ran.stdout).trim().split("\n").map((l) => JSON.parse(l));
      assertEquals(told.slice(0, 5), [
        { step: "s1", text: "writes note.txt", path: "/shared/proj/note.txt" },
        { activity: "compiling: a line that is no event" },
        { ended: "s1", how: "done" },
        { step: "s2", text: "tries the tests" },
        { ended: "s2", how: "failed", note: "exit 1" },
      ]);
      const session = told[5]?.end?.session;
      assert(/^ev-\d+$/.test(session), JSON.stringify(told[5]));
      assertEquals(told[5].end, { how: "done", answer: "I am helper, on: say who you are", length: 32, session, files: [{ path: "note.txt", change: "added" }] });
      assertEquals((await sh("cora", "cat /shared/proj/note.txt; grep -c . /var/lib/io-agents/helper/runs/0123456789ab.jsonl; cat /var/lib/io-agents/helper/session")).out, `helper\n9\n${session}`);
      assert((await sh("visits", "cat /var/lib/io-agents/helper/runs/0123456789ab.jsonl")).out.includes("Permission denied"));
      // Handed no folder, it works in one of its own (~/work), and what it changed there is all that is told: not the
      // runtime's cache, nor its program's own settings in its home
      const own = await vm.agent("helper").spawn(exec, { env: { IO_TASK: "say who you are", IO_RUN: "0123456789af", NO_COLOR: "1" } }).output();
      const ownEnd = JSON.parse(dec.decode(own.stdout).trim().split("\n").at(-1)!).end;
      assertEquals(ownEnd.files, [{ path: "note.txt", change: "added" }], dec.decode(own.stdout));
      assertEquals((await sh("helper", "cat ~/work/note.txt; ls -A ~ | grep -c '^.cache$'")).out, "helper\n0");
      // Stopped is stopped: the run's end ends every program of that agent, also one it started in a session of its own.
      const lingering = vm.agent("helper").spawn(exec, { env: { IO_TASK: "linger", IO_RUN: "0123456789ac" }, cwd: "/shared/proj" });
      let count = "";
      for (let i = 0; i < 100 && count !== "2"; i++) (await new Promise((r) => setTimeout(r, 100)), count = (await sh("root", "pgrep -c -u helper -x sleep || true")).out);
      assertEquals(count, "2", "the stand-in left a program in a session of its own");
      lingering.kill("SIGTERM");
      await lingering.status;
      for (let i = 0; i < 50 && count !== "0"; i++) (await new Promise((r) => setTimeout(r, 100)), count = (await sh("root", "pgrep -c -u helper || true")).out);
      assertEquals(count, "0", "nothing of the agent's runs after its task was stopped");
      // ...and the workspace ends every program of a user by itself, as a stop of the person's own agent does for the
      // agents it handed tasks to (never root's)
      const another = vm.agent("helper").spawn(exec, { env: { IO_TASK: "linger", IO_RUN: "0123456789ad" }, cwd: "/shared/proj" });
      for (let i = 0; i < 100 && count !== "2"; i++) (await new Promise((r) => setTimeout(r, 100)), count = (await sh("root", "pgrep -c -u helper -x sleep || true")).out);
      assert(await vm.end("helper") >= 3, "the runner, its program, and the one in a session of its own");
      await another.status;
      assertEquals((await sh("root", "pgrep -c -u helper || true")).out, "0");
      assert(await vm.end("root").then(() => false, () => true), "root's programs are not ended this way");
      // what it leaves outside its home: a program it made its own to become, and a file of its alone
      await sh("helper", "cp /bin/bash /var/tmp/.helper-sh && chmod 4755 /var/tmp/.helper-sh; echo helpers-own > /shared/helper-private && chmod 600 /shared/helper-private");
      // and removed, it is gone: its user, its home, its runs, its entry; what it put into the shared folder stays
      const removed = await sh("cora", "io-agent remove helper; id helper 2>&1; ls /home /var/lib/io-agents /etc/io-agents; cat /shared/from-helper");
      assert(removed.out.includes("helper is removed") && removed.out.includes("no such user") && !/^helper$/m.test(removed.out) && removed.out.endsWith("from-helper"), removed.out);
      // what it owned outside its home is root's now, without a bit that would make a program of it anyone's to become;
      // and its number is never given again: the next agent is another number, and comes into nothing of the old one's
      assertEquals((await sh("root", "stat -c '%a %U %G' /var/tmp/.helper-sh /shared/helper-private")).out, "755 root root\n600 root agents");
      assert((await sh("cora", "io-agent add newbie")).out.includes("newbie is an agent of its own"));
      assertEquals((await sh("root", "id -u newbie; find / /shared -xdev -uid 2000 2> /dev/null | head -n 3")).out, "2001");
      assert((await sh("visits", "/var/tmp/.helper-sh -p -c 'id -u; cat /shared/helper-private' 2>&1")).out.split("\n")[0] !== "2001");
      await sh("cora", "io-agent remove newbie");
    } finally {
      box.close();
      await vm.stop();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// Helpers of each protocol in a real machine, handed their tasks through the box and the door as the person's own
// agent hands them (SPEC §13): the box's records of their steps, their answers and their sessions; nothing of the
// person's own agent's model in what they are given; a change of the box's model leaves a task running, a stop ends it.
Deno.test({
  name: "vm: helpers of each protocol (acp, events, text), set up with io-agent, are handed tasks through the box and the door: their steps in the records under their names, their answers, the files they changed, and going on with a session; nothing of the person's own agent's model in what they are given; a change of the model leaves a task running, and a stop ends it with all its programs",
  ignore: !able,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "io-vmh-" });
    const fixture = (n: string) => new URL(`./fixtures/agents/${n}`, import.meta.url).pathname;
    const opt = {
      deno: Deno.execPath(), "guest.ts": new URL("../src/inside/guest.ts", import.meta.url).pathname, ...agentFiles,
      "fixtures/acp.ts": fixture("acp.ts"), "fixtures/events.sh": fixture("events.sh"), "fixtures/text.sh": fixture("text.sh"),
    };
    const vm = openWorkspace({
      dir: `${dir}/v`, network: `${dir}/n`, reach: `${dir}/r`, tools: { net: tool("io-net"), scope: tool("io-scope") }, kit, opt,
      limits: { cpus: 2, memory: 2 ** 31, disk: 8 * 2 ** 30 }, said: () => {},
    });
    // (the door's part as the door has it, over this machine: a task as an agent's user, an end of all of a user's programs)
    const tasks = new Tasks({ spawn: (user, argv, env, cwd) => vm.agent(user).spawn(argv, { env, cwd }), end: (user) => vm.end(user) });
    let w: Awaited<ReturnType<typeof start>> | undefined;
    try {
      await vm.start();
      const sh = async (user: string, script: string) => {
        const r = await vm.as(user).spawn(["/bin/sh", "-c", script]).output();
        return (dec.decode(r.stdout) + dec.decode(r.stderr)).trim();
      };
      const until = async (check: () => Promise<boolean> | boolean, what: string, ms = 20_000) => {
        for (const t0 = Date.now(); !await check(); await new Promise((r) => setTimeout(r, 100))) if (Date.now() - t0 > ms) throw new Error(`${what}: not within ${ms} ms`);
      };
      // cora sets them up as the person's own agent would: one of each protocol, with a folder of /shared for each
      const deno = "/opt/io/deno run --quiet --no-config --allow-all";
      const made = await sh("cora", [
        `io-agent add acpy && io-agent set acpy --protocol acp -- ${deno} /opt/io/fixtures/acp.ts`,
        "io-agent add evy && io-agent set evy --protocol events -- /bin/sh /opt/io/fixtures/events.sh",
        "io-agent add texty && io-agent set texty --protocol text -- /bin/sh /opt/io/fixtures/text.sh",
        "io-agent add envy && io-agent set envy --protocol text -- /bin/sh -c 'env | sort; echo --; tr \"\\0\" \"\\n\" < /proc/$PPID/environ | sort'",
        "mkdir -p /shared/a /shared/e /shared/t && io-agent list",
      ].join(" && "));
      assert(made.endsWith(`acpy\tacp: ${deno} /opt/io/fixtures/acp.ts\tidle\nenvy\ttext: /bin/sh -c 'env | sort; echo --; tr "\\0" "\\n" < /proc/$PPID/environ | sort'\tidle\nevy\tevents: /bin/sh /opt/io/fixtures/events.sh\tidle\ntexty\ttext: /bin/sh /opt/io/fixtures/text.sh\tidle`), made);
      // the box, whose agent hands them tasks (test/delegateworld.ts), with this door's part for its tasks
      w = await start((t, _say, gone, line) => tasks.run(t, async (text) => await line(text), new Promise((r) => gone.aborted ? r(0) : gone.addEventListener("abort", r))));
      const of = (name: string) => w!.lines().filter((l) => l.startsWith(`${name} `) || l.startsWith(`${name}:`));
      // acp: its tool calls are its steps under its name, what it asked to be allowed is said, its answer, its session
      const a = (await w.tool({ to: "acpy", task: "say who you are", cwd: "/shared/a" })).text ?? "";
      assert(a.startsWith("acpy is done") && a.includes("Its answer:\nI am acpy, on: say who you are") && a.includes("Files it changed in /shared/a: note.txt (added).") && a.includes("To go on with it"), a);
      // (the device has the records a moment after the box: what it was told last may still be on its way)
      await until(() => of("acpy").length >= 5, "acpy's records on the device");
      assertEquals(of("acpy"), [
        "acpy step: Read notes.txt (/shared/a/notes.txt)",
        'acpy: "Read notes.txt" ended done',
        "acpy activity: allowed: Write note.txt",
        "acpy step: Write note.txt (/shared/a/note.txt)",
        'acpy: "Write note.txt" ended done',
      ]);
      const a2 = (await w.tool({ to: "acpy", task: "go on", cwd: "/shared/a", continue: true })).text ?? "";
      assert(a2.includes("I am acpy, on: go on (going on with acp-1)") && !a2.includes("began a new one"), a2);
      assertEquals((await sh("cora", "cat /shared/a/note.txt; cat /var/lib/io-agents/acpy/session; ls /var/lib/io-agents/acpy/runs | wc -l")), "acpy\nacp-1\n2");
      // events: its steps, a line that is no event as a step's words, its answer and its session, given back
      const e = (await w.tool({ to: "evy", task: "count to three", cwd: "/shared/e" })).text ?? "";
      assert(e.startsWith("evy is done") && e.includes("Its answer:\nI am evy, on: count to three") && e.includes("note.txt (added)"), e);
      await until(() => of("evy").length >= 5, "evy's records on the device");
      assertEquals(of("evy"), [
        "evy step: writes note.txt (/shared/e/note.txt)",
        "evy activity: compiling: a line that is no event",
        'evy: "writes note.txt" ended done',
        "evy step: tries the tests",
        'evy: "tries the tests" ended failed (exit 1)',
      ]);
      await w.tool({ to: "evy", task: "and on", cwd: "/shared/e", continue: true });
      await until(() => of("evy").some((l) => /^evy step: goes on with ev-\d+$/.test(l)), "evy going on with its session");
      // text: what it prints is its answer; it keeps no session, so it is offered none to go on with
      const t = (await w.tool({ to: "texty", task: "read me", cwd: "/shared/t" })).text ?? "";
      assert(t.startsWith("texty is done") && t.includes("I am texty. I read: read me\n(and IO_TASK says the same)") && !t.includes("To go on with it"), t);
      // what a helper is given, the runner and its program alike: its own, the task, and nothing of the model's
      const env = (await w.tool({ to: "envy", task: "say what you were given" })).text ?? "";
      const [own, runner] = env.slice(env.indexOf("Its answer:\n") + 12).split("\n--\n").map((part) => part.split("\n").map((l) => l.split("=")[0]).filter((n) => /^[A-Z_]+$/.test(n)));
      assertEquals(own.filter((n) => !["PWD", "OLDPWD", "SHLVL", "_"].includes(n)), ["HOME", "IO_TASK", "LANG", "LOGNAME", "NO_COLOR", "PATH", "SHELL", "USER"], env);
      assertEquals(runner.filter((n) => !["PWD", "OLDPWD"].includes(n)), ["DENO_DIR", "DENO_NO_UPDATE_CHECK", "HOME", "IO_RUN", "IO_TASK", "LANG", "LOGNAME", "NO_COLOR", "PATH", "SHELL", "USER"], env);
      assert(!/IO_MODEL|10\.0\.2\.2/.test(env), env);
      // A change of the box's model while a task runs: the change is made at once (the lead's turn is over), and the
      // task goes on, for it does not run on that model. A stop of it ends it, with all its programs.
      const call = w.tool({ to: "acpy", task: "hang on", cwd: "/shared/a", wait: 2 });
      await until(() => of("acpy").filter((l) => l === "acpy step: Read notes.txt (/shared/a/notes.txt)").length === 3, "the third task's first step");
      const handle = /Its handle is ([0-9a-f]{12})/.exec((await call).text ?? "")?.[1];
      assert(handle, "a task that outlasts its wait gives a handle");
      w.ev().agents([{ name: "lead", state: "idle" }]);
      assertEquals((await w.c.model({ trial: true })).ok?.to, "trial");
      await until(() => w!.modelAsks.includes("now"), "the change of the model");
      // (the harness is started again on the new model, and attaches anew: its tools are its own again)
      await w.attach();
      await new Promise((r) => setTimeout(r, 1000));
      assert(+(await sh("root", "pgrep -c -u acpy || true")) >= 1 && !w.lines().some((l) => l.includes("ended stopped")), "the task goes on");
      await w.c.stop("acpy");
      await until(async () => (await sh("root", "pgrep -c -u acpy || true")) === "0", "every program of acpy ended");
      await until(() => w!.lines().includes('acpy: "Read notes.txt" ended stopped'), "its step stopped");
      const stopped = await w.tool({ handle });
      assert(stopped.text?.startsWith("acpy was stopped"), JSON.stringify(stopped));
    } finally {
      await w?.done();
      await vm.stop();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// The desktop in a real machine (SPEC §12): what it needs comes from Debian, so this one has a gateway to the internet
// (Io's own, as the door runs it); where Debian cannot be reached the test says so and stops there.
Deno.test({
  name: "vm: the desktop is desk's alone: from cora and from an agent of hers, no connection to its display, its RFB server, its buses or its accessibility bus; Io's service at cora's socket only; the door reaches the person's through the machine's channel",
  ignore: !able,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "io-vmd-" });
    await Deno.mkdir(`${dir}/g`), await Deno.mkdir(`${dir}/gp`);
    const gateway = new Deno.Command(Deno.execPath(), {
      args: ["run", "--quiet", "--allow-net", "--allow-read", "--allow-write", "--allow-env", "--allow-sys", new URL("../src/net/gateway.ts", import.meta.url).pathname, "--dir", `${dir}/g`, "--private", `${dir}/gp`, "sandbox"],
      stdin: "piped", stdout: "null", stderr: "null",
    }).spawn();
    const opt = {
      deno: Deno.execPath(), "guest.ts": new URL("../src/inside/guest.ts", import.meta.url).pathname,
      "screen.ts": new URL("../src/inside/screen.ts", import.meta.url).pathname, "look.py": new URL("../src/inside/look.py", import.meta.url).pathname,
      ...agentFiles,
    };
    const vm = openWorkspace({
      dir: `${dir}/v`, network: `${dir}/g/sandbox`, reach: `${dir}/r`, tools: { net: tool("io-net"), scope: tool("io-scope") }, kit, opt,
      limits: { cpus: 2, memory: 3 * 2 ** 30, disk: 8 * 2 ** 30 }, said: () => {},
    });
    let svc: { kill(): void; status: Promise<unknown> } | undefined;
    try {
      await vm.start();
      const sh = async (user: string, script: string) => {
        const r = await vm.as(user).spawn(["/bin/sh", "-c", script]).output();
        return (dec.decode(r.stdout) + dec.decode(r.stderr)).trim();
      };
      // as the door does at each start of the machine, and before the service's first start
      const root = vm.as("root");
      await desktopFolders(root);
      const t0 = Date.now();
      try {
        await desktopNeeds(root);
      } catch (e) {
        console.log(`vm: the desktop's part is skipped: what it needs could not be installed from Debian here (${(e as Error).message.slice(-120)})`);
        return;
      }
      console.log(`vm: what the desktop needs was installed in ${Math.round((Date.now() - t0) / 1000)} s`);
      const person = crypto.randomUUID().replaceAll("-", "");
      const started = vm.as("desk").spawn(desktopService("/opt/io/deno"), { env: { IO_PERSON_TOKEN: person } });
      svc = started;
      const out = started.stdout.pipeThrough(new TextDecoderStream()).getReader();
      let said = "";
      while (!said.includes("\n")) said += (await out.read()).value ?? "";
      assertEquals(said.trim(), `io-screen: unix:${DESKTOP.person}`);
      // the door's way to the person's socket: a socket on the computer, carried by Io's agent in the machine
      const reached = await vm.reach("screen", "desktop");
      const ask = (path: string, token?: string) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = request({ socketPath: reached, path, headers: { host: "desktop", ...(token ? { authorization: `Bearer ${token}` } : {}) } }, (res) => {
            let body = "";
            res.on("data", (b: Uint8Array) => body += dec.decode(b));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
          });
          req.on("error", reject);
          req.end();
        });
      assertEquals((await ask("/frame?after=0")).status, 401);
      const t1 = Date.now(), first = await ask("/frame?after=0", person);
      const frame = JSON.parse(first.body);
      assert(first.status === 200 && frame.w === 1280 && frame.h === 800 && frame.jpeg.startsWith("/9j/"), first.body.slice(0, 200));
      console.log(`vm: the desktop's first picture came ${Date.now() - t1} ms after it was first wanted`);
      // the agent's socket: cora's, through Io's service
      const look = JSON.parse(await sh("cora", `curl -s --unix-socket ${DESKTOP.agent} http://desktop/look`));
      assert(Array.isArray(look.windows) && Array.isArray(look.items), JSON.stringify(look).slice(0, 200));
      // An agent of cora's, a user of its own (as io-agent makes one)
      assert((await sh("cora", "io-agent add helper")).includes("helper is an agent of its own"));
      // every socket of the desktop's, as root finds them (desk's folder, its X server's), and the agent's socket of
      // the service: tried as cora and as her agent
      const sockets = (await sh("root", `find /tmp/.X11-unix ${DESKTOP.dir} -type s | sort`)).split("\n").filter(Boolean);
      assert(sockets.some((s) => s.startsWith("/tmp/.X11-unix/X")) && sockets.includes(`${DESKTOP.dir}/rfb.sock`) && sockets.includes(`${DESKTOP.dir}/bus`) && sockets.some((s) => s.startsWith(`${DESKTOP.dir}/at-spi/`)), sockets.join(" "));
      const tries = (paths: string[]) =>
        `python3 -c 'import socket,sys
for p in sys.argv[1:]:
  s = socket.socket(socket.AF_UNIX)
  try: s.connect(p); print(p, "connected")
  except Exception as e: print(p, type(e).__name__)' ${paths.join(" ")}`;
      for (const user of ["cora", "helper"]) {
        const tried = (await sh(user, tries([...sockets, DESKTOP.agent]))).split("\n");
        if (Deno.env.get("IO_TEST_SAY")) console.log(tried.map((l) => `${user}: ${l}`).join("\n"));
        for (const line of tried.slice(0, sockets.length)) assert(line.endsWith(" PermissionError"), `${user}: ${line}`);
        assertEquals(tried.at(-1), `${DESKTOP.agent} ${user === "cora" ? "connected" : "PermissionError"}`);
        // nor its display by its name, nor with what is in desk's folder: there is no other way in
        assert((await sh(user, `ls ${DESKTOP.dir} 2>&1; cat ${DESKTOP.dir}/Xauthority 2>&1`)).split("\n").every((l) => l.includes("Permission denied")), user);
      }
      // nothing of the desktop listens where no file's rights hold: no abstract socket (X's, a bus's), and no port
      const abstract = await sh("root", "awk '$8 ~ /^@/ { print $8 }' /proc/net/unix | grep -E 'X11|dbus|io-desk|at-spi|a11y' || true");
      assertEquals(abstract, "", "an abstract socket of the desktop's");
      assertEquals(await sh("root", "ss -Hltnp | grep -cE 'Xtigervnc|firefox|dbus|deno' || true"), "0");
      // when the machine runs short of memory, the desktop's programs are the first its kernel ends; and the door's way
      // in, which Io's agent opens as desk (socat), is an ordinary program, never the agent's last choice
      const scores = (await sh("root", "for p in $(pgrep -u desk); do echo \"$(cat /proc/$p/comm) $(cat /proc/$p/oom_score_adj)\"; done | sort -u")).split("\n");
      assert(scores.every((l) => l.startsWith("socat ") ? l === "socat 0" : l.endsWith(" 500")), scores.join(", "));
      // what it holds of the machine while it runs, without a browser
      console.log(`vm: the desktop without a browser: ${await sh("root", "for p in $(pgrep -u desk); do awk '/^Pss:/{print $2}' /proc/$p/smaps_rollup; done | awk '{s+=$1} END {printf \"%d MiB in %d programs\", s/1024, NR}'")}`);
    } finally {
      try {
        svc?.kill();
      } catch { /* ended */ }
      await vm.stop();
      try {
        gateway.kill();
      } catch { /* ended */ }
      await gateway.status;
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// What one user of the machine does takes nothing of another's (the release review of 2026-11-22, machine-1 to -4, -7
// and -8). No program of the desktop runs here: the machine is the stock image with Io's agent, and each check plays
// the user who would try.
Deno.test({
  name: "vm: one user takes nothing of another's: the ways' folders and X's are root's, ssh is off, the desktop's socket is dialled as its user, one way's crowd takes no place of another's, the monitor's words are counted and its serial console keeps nothing, and the kernel ends a crowd of small programs for memory before Io's agent",
  ignore: !able,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "io-vmu-" });
    let words = 0; // the monitor's own lines, as the door's log is given them
    const vm = openWorkspace({
      dir: `${dir}/v`, network: `${dir}/n`, reach: `${dir}/r`, tools: { net: tool("io-net"), scope: tool("io-scope") }, kit,
      opt: { deno: Deno.execPath(), "guest.ts": new URL("../src/inside/guest.ts", import.meta.url).pathname },
      // (the person's own agent's way is carried; the visits account's is not, so what waits there stays waiting)
      ways: { host: `${dir}/h.sock` }, limits: { cpus: 2, memory: 2 ** 31, disk: 8 * 2 ** 30 },
      said: (line) => void (line.includes("the workspace's machine:") && words++),
    });
    await Deno.mkdir(`${dir}/r`, { recursive: true });
    const box = Deno.listen({ transport: "unix", path: `${dir}/h.sock` });
    (async () => {
      for await (const c of box) {
        const buf = new Uint8Array(4096), n = await c.read(buf).catch(() => null);
        await c.write(new TextEncoder().encode(`the box heard: ${dec.decode(buf.subarray(0, n ?? 0)).trim()}\n`)).catch(() => {});
        c.close();
      }
    })().catch(() => {});
    const failed: string[] = [];
    const check = (ok: boolean, what: string) => void (ok || failed.push(what));
    try {
      await vm.start();
      const sh = async (user: string, script: string) => {
        const r = await vm.as(user).spawn(["/bin/sh", "-c", script]).output();
        return (dec.decode(r.stdout) + dec.decode(r.stderr)).trim();
      };
      const unix = (path: string, say = "a line of coras") =>
        `python3 -c "import socket;s=socket.socket(socket.AF_UNIX);s.settimeout(5);s.connect('${path}');s.sendall(b'${say}\\n');print(s.recv(200).decode().strip())" 2>&1 | tail -n 1`;
      // machine-1: a way's folder is root's, which its user may pass through and not write; nobody logs in over ssh
      const ways = await sh("root", "stat -c '%U:%G %a' /run/io /run/io-visits; stat -c '%U %a' /run/io/host.sock /run/io-visits/shared.sock");
      check(ways === "root:cora 710\nroot:visits 710\ncora 600\nvisits 600", `machine-1: the ways' folders and sockets are ${JSON.stringify(ways)}`);
      const swap = await sh("visits", "mv /run/io-visits/shared.sock /run/io-visits/held 2>&1; ln -s /etc/hostname /run/io-visits/x 2>&1; mv /run/io-visits/held /run/io-visits/shared.sock 2> /dev/null; rm -f /run/io-visits/x 2> /dev/null; echo tried");
      check((swap.match(/Permission denied/g) ?? []).length === 2, `machine-1: visits changes its way's folder: ${swap}`);
      check(await sh("cora", unix("/run/io/host.sock")) === "the box heard: a line of coras", "machine-1: cora's way answers");
      const ssh = await sh("root", "systemctl is-enabled ssh.service ssh.socket 2>&1 | sort -u; ss -Hltn 'sport = :22' | wc -l");
      check(ssh === "masked\n0", `machine-1: ssh is ${JSON.stringify(ssh)}`);
      // ...by no way sshd may be reached: its port, and the Unix socket and the vsock port systemd makes for it by
      // itself, tried by a user with a key it let in itself
      const login = `mkdir -p ~/.ssh && chmod 700 ~/.ssh && ssh-keygen -q -t ed25519 -N "" -f ~/.ssh/k && cp ~/.ssh/k.pub ~/.ssh/authorized_keys
o="-i $HOME/.ssh/k -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o BatchMode=yes -o ConnectTimeout=5 -o LogLevel=ERROR"
for way in "ProxyCommand=socat - UNIX-CONNECT:/run/ssh-unix-local/socket" "ProxyCommand=socat - VSOCK-CONNECT:1:22" "ProxyCommand=socat - VSOCK-CONNECT:3:22" "Port=22"; do
  echo "$way: $(ssh $o -o "$way" visits@127.0.0.1 'echo logged-in; cat /proc/self/cgroup' 2>&1 | tr '\\n' ' ' | cut -c1-120)"
done`;
      const logins = await sh("visits", login);
      check(logins.split("\n").length === 4 && !logins.includes("logged-in"), `machine-1: visits logs into the machine:\n${logins}`);
      // and a user has no manager of its own, whose programs would not be Io's agent's (systemd lets anyone ask for one
      // that stays, "linger"); cora, who administers the machine, may have hers
      await sh("visits", 'loginctl enable-linger "$(id -un)" > /dev/null 2>&1; sleep 2; XDG_RUNTIME_DIR=/run/user/$(id -u) systemd-run --user --unit=stay sleep 300 > /dev/null 2>&1; true');
      const outside = await sh("root", "for p in $(pgrep -u visits); do cat /proc/$p/cgroup; done | sort -u | grep -v '/io-guest.service$' || true");
      check(outside === "", `machine-1: visits has programs that are not Io's agent's: ${outside}`);
      const hers = await sh("root", "loginctl enable-linger cora; sleep 2; systemctl is-active user@1000.service; loginctl disable-linger cora; systemctl stop user@1000.service; loginctl disable-linger visits");
      check(hers === "active", `machine-1: cora's own manager is ${hers}`);
      if (Deno.env.get("IO_TEST_SAY")) console.log(`machine-1: as visits, with a key of its own:\n${logins}`);
      // machine-7: X's sockets are made where desk alone (and root) writes: no user holds the desktop's numbers
      const x = await sh("root", "stat -c '%U:%G %a' /tmp/.X11-unix");
      check(x === "root:desk 1770", `machine-7: /tmp/.X11-unix is ${x}`);
      const squat = await sh("visits", `python3 -c "import socket;socket.socket(socket.AF_UNIX).bind('/tmp/.X11-unix/X5')" 2>&1 | tail -n 1`);
      check(squat.includes("PermissionError"), `machine-7: visits takes a display's number: ${squat || "it did"}`);
      // machine-8: the door's dial reaches the desktop's own socket, as desk; desk then points that socket at one of
      // visits's, which desk itself cannot open, and the dial reaches nothing
      const listen = (user: string, path: string, words: string) =>
        vm.as(user).spawn(["python3", "-c", `import socket,os\ns=socket.socket(socket.AF_UNIX)\ns.bind(os.path.expanduser('${path}'))\ns.listen(4)\nwhile True:\n  c,_=s.accept()\n  c.sendall(b'${words}\\n')\n  c.close()`]);
      await sh("root", "install -d -o desk -g desk -m 0700 /run/io-desk");
      const visitsListens = listen("visits", "~/v.sock", "visits here"), deskListens = listen("desk", "/run/io-desk/desktop.sock", "desk here");
      await new Promise((r) => setTimeout(r, 800));
      const reached = await vm.reach("screen", "desktop");
      const heard = () =>
        new Promise<string>((resolve) => {
          (async () => {
            const c = await Deno.connect({ transport: "unix", path: reached });
            await c.write(new TextEncoder().encode("GET /frame HTTP/1.1\r\nauthorization: Bearer the-persons-token\r\n\r\n"));
            const buf = new Uint8Array(200), n = await c.read(buf).catch(() => null);
            c.close();
            resolve(dec.decode(buf.subarray(0, n ?? 0)).trim());
          })().catch((e) => resolve(`(${(e as Error).message})`));
          setTimeout(() => resolve("(no answer)"), 8000);
        });
      const own = await heard();
      check(own === "desk here", `machine-8: the door's dial to the desktop's socket heard ${JSON.stringify(own)}`);
      deskListens.kill("SIGKILL");
      await sh("desk", "rm -f /run/io-desk/desktop.sock; ln -s /home/visits/v.sock /run/io-desk/desktop.sock");
      const other = await heard();
      check(!other.includes("visits here"), `machine-8: the person's desktop connection reached visits: ${other}`);
      if (Deno.env.get("IO_TEST_SAY")) console.log(`machine-8: the dial heard ${JSON.stringify(own)} from desk's socket, and ${JSON.stringify(other)} once desk had linked it to visits's (${await sh("root", "ls -l /run/io-desk/desktop.sock /home/visits/v.sock 2>&1 | cut -c1-90")})`);
      visitsListens.kill("SIGKILL");
      // machine-4: a crowd of visits's at its own way takes no place of cora's at hers
      const crowd = vm.as("visits").spawn(["python3", "-c", "import socket,time\nk=[]\nfor i in range(150):\n  s=socket.socket(socket.AF_UNIX)\n  try: s.connect('/run/io-visits/shared.sock'); k.append(s)\n  except Exception: pass\nprint(len(k), flush=True)\ntime.sleep(30)"]);
      await new Promise((r) => setTimeout(r, 2000));
      const answered = await sh("cora", `for i in 1 2 3 4 5; do ${unix("/run/io/host.sock")}; done | grep -c "the box heard"`);
      check(answered === "5", `machine-4: cora's way answered ${answered} of 5 while visits crowded its own`);
      crowd.kill("SIGKILL");
      // machine-3: what root makes the monitor say reaches the door's log at 60 lines a minute; the serial console keeps nothing
      const before = words;
      const wrote = await sh("root", `python3 -c "f = open('/dev/port', 'r+b', buffering=0)\nfor i in range(20000): f.seek(128); f.write(bytes([i % 256]))\nprint('20000 bytes to port 0x80')" 2>&1 | tail -n 1; head -c 2000000 /dev/zero > /dev/ttyS0 2> /dev/null; true`);
      await new Promise((r) => setTimeout(r, 1500));
      check(words - before <= 61, `machine-3: ${words - before} of the monitor's lines reached the door's log within the minute (${wrote})`);
      if (Deno.env.get("IO_TEST_SAY")) console.log(`machine-3: root wrote to the debug port (${wrote}); ${words - before} of the monitor's lines reached the door's log`);
      const kept = await Deno.stat(`${dir}/v/run/console.log`).then((s) => s.size, () => 0);
      check(kept < 64 << 10, `machine-3: the serial console kept ${kept} bytes`);
      // machine-2: Io's agent is the kernel's last choice for memory, and what it starts is not
      const scores = await sh("root", "systemctl show -p OOMScoreAdjust --value io-guest.service; cat /proc/$(systemctl show -p MainPID --value io-guest.service)/oom_score_adj; cat /proc/self/oom_score_adj");
      check(scores === "-1000\n-1000\n0", `machine-2: the agent's scores, and a program's: ${JSON.stringify(scores)}`);
      const agentBefore = await sh("root", "systemctl show -p MainPID -p NRestarts --value io-guest.service");
      const stays = vm.as("cora").spawn(["/bin/sh", "-c", "exec sleep 300"]);
      // (each smaller than the agent, and together more than the machine has)
      await sh("visits", "for i in $(seq 1 400); do perl -e '$x = \"a\" x (8 << 20); sleep 40' & done; sleep 25; true").catch(() => "");
      await vm.end("visits").catch(() => 0);
      const agentAfter = await sh("root", "systemctl show -p MainPID -p NRestarts --value io-guest.service").catch(() => "(no answer)");
      check(agentAfter === agentBefore, `machine-2: the agent was ${JSON.stringify(agentBefore)} and is ${JSON.stringify(agentAfter)}`);
      check((await sh("root", "pgrep -c -u cora -x sleep || true")) === "1", "machine-2: cora's program went with the agent");
      stays.kill("SIGKILL");
      assertEquals(failed, []);
    } finally {
      box.close();
      await vm.stop();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// The machine's console (SPEC §12): a trace of a machine that does not answer, and of a size.
Deno.test({
  name: "vm: a machine's console leaves a trace, of a size: its last words in a file that is written over, as plain characters, and none of them in the door's log; a machine that does not answer is said with them",
  ignore: !able,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "io-vmc-" }), said: string[] = [];
    const guest = new URL("../src/inside/guest.ts", import.meta.url).pathname;
    const machine = (name: string, more: Record<string, unknown>) =>
      openWorkspace({
        dir: `${dir}/${name}`, network: `${dir}/${name}n`, reach: `${dir}/${name}r`, tools: { net: tool("io-net"), scope: tool("io-scope") }, kit,
        opt: { deno: Deno.execPath(), "guest.ts": guest }, limits: { cpus: 2, memory: 2 ** 31, disk: 8 * 2 ** 30 },
        said: (line: string) => void said.push(line), console: `${dir}/${name}.console`, ...more,
      });
    const MOST = 256 << 10, plain = (text: string) => !/[^\n\x20-\x7e]/.test(text);
    const vm = machine("a", {});
    try {
      await vm.start();
      // what it said as it came up is there, as plain characters
      const boot = await Deno.readTextFile(`${dir}/a.console`);
      assert(/Linux version/.test(boot) && /systemd/.test(boot) && plain(boot) && boot.length <= MOST, `${boot.length}: ${boot.slice(-200)}`);
      // root writes more to the console than is kept, and what steers a terminal with it: after the machine has
      // stopped, the file holds its last words within the measure, plain; the door's log has none of them
      const before = said.length;
      // The guest can answer before its login prompt starts. The prompt takes over ttyS0 and can cut a write
      // short with EIO. Give this test the port, and report a failed write even if the last marker would succeed.
      const wrote = await vm.as("root").spawn(["/bin/sh", "-ec", String.raw`
        systemctl stop serial-getty@ttyS0.service
        exec > /dev/ttyS0
        printf 'IO-MARK-BEGIN\n'
        head -c 1000000 /dev/zero | tr '\0' 'A' | fold -w 100
        printf '\033[2J\033]0;title\007IO-MARK-END\n'
      `]).output();
      assert(wrote.success, dec.decode(wrote.stderr));
      await vm.stop();
      const kept = await Deno.readTextFile(`${dir}/a.console`), size = (await Deno.stat(`${dir}/a.console`)).size;
      assert(size > MOST - 1024 && size <= MOST && kept.includes("IO-MARK-END") && !kept.includes("IO-MARK-BEGIN") && plain(kept), `${size}: ${JSON.stringify(kept.slice(-120))}`);
      assertEquals((await Deno.stat(`${dir}/a.console`)).mode! & 0o777, 0o600);
      assert(!said.slice(before).some((l) => /AAAA|IO-MARK/.test(l)), said.slice(before).join("\n").slice(0, 300));
      // A machine whose agent never answers (here: Io's agent is a program that only waits), given 25 s for it: the
      // door says that it did not answer, with the last its console said and where the rest is; and tries again
      const idle = `${dir}/idle.ts`;
      await Deno.writeTextFile(idle, "setInterval(() => {}, 1 << 30);\n");
      const silent = machine("b", { opt: { deno: Deno.execPath(), "guest.ts": idle }, boot: 25_000 });
      const from = said.length;
      void silent.start().catch(() => {});
      try {
        let line: string | undefined;
        for (let i = 0; i < 600 && !line; i++) (await new Promise((r) => setTimeout(r, 100)), line = said.slice(from).find((l) => l.includes("did not answer")));
        assert(line, `nothing was said of a machine that did not answer: ${said.slice(from).join(" | ").slice(0, 400)}`);
        const about = said.slice(said.indexOf(line)).join("\n");
        assert(about.includes(`${dir}/b.console`) && /its console's last lines/.test(about) && plain(about), about.slice(0, 600));
        // (what a machine says last as it comes up without its agent: its own log-in line, or its first start's end)
        assert(/login:|cloud-init|Reached target|Started|systemd/.test(about.slice(about.indexOf("last lines"))), about.slice(0, 900));
        assert(/Linux version/.test(await Deno.readTextFile(`${dir}/b.console`)));
        if (Deno.env.get("IO_TEST_SAY")) console.log(about.slice(0, 1500));
      } finally {
        await silent.stop();
      }
    } finally {
      await vm.stop();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "vm: the check of a computer (io wall --vm) says what there is to go by when its machine does not answer: its monitor's words and the last of its console, then the sentence",
  ignore: !able,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "io-vmw-" });
    try {
      const wall = (files: string, ...args: string[]) => new Deno.Command(Deno.execPath(), {
        args: ["run", "--quiet", "--allow-all", new URL("../src/main.ts", import.meta.url).pathname, "wall", "--vm", files, ...args],
        env: { ...Deno.env.toObject(), TMPDIR: `${dir}/tmp` }, stdout: "piped", stderr: "piped",
      }).output();
      // Even an existing image must match its pin before the trial boot. An empty disk is refused in place.
      await Deno.mkdir(`${dir}/kit`), await Deno.mkdir(`${dir}/tmp`);
      for (const f of ["vmm", "firmware"]) await Deno.copyFile(`${kit}/${f}`, `${dir}/kit/${f}`);
      await Deno.chmod(`${dir}/kit/vmm`, 0o700);
      await (await Deno.open(`${dir}/kit/image.raw`, { create: true, write: true })).close();
      await Deno.truncate(`${dir}/kit/image.raw`, 64 << 20);
      const refused = await wall(`${dir}/kit`), why = dec.decode(refused.stderr);
      assert(!refused.success && why.includes("image.raw does not match tools/vm.pins"), why.slice(-600));
      assertEquals((await Deno.stat(`${dir}/kit/image.raw`)).size, 64 << 20);
      assertEquals([...Deno.readDirSync(`${dir}/tmp`)].length, 0);
      // With the verified kit, one second is too short for a fresh Debian first boot.
      const began = Date.now();
      const ran = await wall(kit, "--wait", "1");
      const out = dec.decode(ran.stdout), err = dec.decode(ran.stderr);
      assert(ran.code !== 0 && Date.now() - began < 90_000, `exit ${ran.code} after ${Date.now() - began} ms`);
      assert(/^io wall: a machine was started and did not answer within 1 seconds?; its console/m.test(err), err.slice(-600));
      assert(out.includes("a machine's monitor in a container") && !/[^\n\x20-\x7e]/.test(out + err), out.slice(-300));
      // (nothing of the check is left in its scratch folder)
      assertEquals([...Deno.readDirSync(`${dir}/tmp`)].length, 0);
      if (Deno.env.get("IO_TEST_SAY")) console.log(`${out.slice(-700)}\n${err.slice(-700)}`);
      // And a machine that answers (the real image, and no time named): it is given what the door gives any machine,
      // five minutes and not a number of the check's own, and the check says how long it took of them.
      const real = await wall(kit);
      const told = dec.decode(real.stdout);
      assert(real.success, dec.decode(real.stderr).slice(-600));
      assert(/^a workspace's machine starts on this computer, and runs a program as its user \(it answered after \d+ s; it is given five minutes\)$/m.test(told), told.slice(-400));
      assertEquals([...Deno.readDirSync(`${dir}/tmp`)].length, 0);
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// A machine whose network never comes up (SPEC §12). Its seed is the door's own but for what it says of the network:
// here the card asks for an address, which nobody on Io's network gives, and is required for the machine to count as
// online, so the machine's own start waits for it, two minutes, as a stock image does. Io's agent does not.
Deno.test({
  name: "vm: a machine whose network never comes up answers the door within seconds, and a program started in it is told at once that there is no network; a machine set up before is given the agent's unit and the network's setting at its next start, and starts by them from then on",
  ignore: !able,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "io-vmn-" }), said: string[] = [];
    const machine = () =>
      openWorkspace({
        dir: `${dir}/v`, network: `${dir}/n`, reach: `${dir}/r`, tools: { net: tool("io-net"), scope: tool("io-scope") }, kit,
        opt: { deno: Deno.execPath(), "guest.ts": new URL("../src/inside/guest.ts", import.meta.url).pathname },
        limits: { cpus: 2, memory: 2 ** 31, disk: 8 * 2 ** 30 }, said: (line: string) => void said.push(line), console: `${dir}/console`,
      });
    const within = async (vm: ReturnType<typeof machine>, ms: number) => {
      const began = Date.now(), late = Symbol("late");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const how = await Promise.race([vm.start(), new Promise<typeof late>((r) => timer = setTimeout(() => r(late), ms))]);
      clearTimeout(timer);
      assert(how !== late, `the machine had not answered after ${ms / 1000} s: ${said.filter((l) => !/io_uring|sparse=on/.test(l)).join(" | ").slice(0, 600)}`);
      return Date.now() - began;
    };
    let vm = machine();
    try {
      await vm.prepare();
      const asks = 'version: 2\nethernets:\n  io0:\n    match:\n      name: "en*"\n    dhcp4: true\n    dhcp6: false\n    accept-ra: false\n    link-local: []\n';
      await Deno.writeFile(`${dir}/v/seed.img`, seed(crypto.randomUUID(), asks), { mode: 0o600 });
      const took = await within(vm, 30_000);
      const sh = async (user: string, script: string) => {
        const began = Date.now(), r = await vm.as(user).spawn(["/bin/sh", "-c", script]).output();
        return { code: r.code, out: (dec.decode(r.stdout) + dec.decode(r.stderr)).trim(), ms: Date.now() - began };
      };
      // the machine itself is still waiting for its network, and has none: the door is in all the same, the first
      // start is done, and what the console said shows the order (the agent before the end of that wait)
      const state = await sh("root", "systemctl is-active systemd-networkd-wait-online.service; ip -4 -o addr show scope global | wc -l; test -e /var/lib/io/first-start-done && echo done; id -un cora desk visits guests | tr '\\n' ' '");
      assertEquals(state.out, "activating\n0\ndone\ncora desk visits guests", state.out);
      const shown = await Deno.readTextFile(`${dir}/console`);
      assert(/Started io-guest\.service/.test(shown) && /Starting systemd-networkd-wait-onl/.test(shown), shown.slice(-1500));
      assert(!/Network Stage|Reached target network-online|Finished systemd-networkd-wait-onl|Failed to start systemd-networkd-wait-onl/.test(shown), shown.slice(-1500));
      // a program of a user is told at once: of an address, and of a name
      const tried = await sh("cora", `python3 -c "
import socket
for what, ask in (('address', lambda: socket.create_connection(('10.0.2.2', 80), timeout=20)), ('name', lambda: socket.getaddrinfo('deb.debian.org', 443))):
    try: ask(); print(what, 'answered')
    except OSError as e: print(what + ':', e)
"`);
      assert(/^address: \[Errno 101\] Network is unreachable$/m.test(tried.out) && /^name: .*(name resolution|not known)/m.test(tried.out) && tried.ms < 5000, `${tried.ms} ms: ${tried.out}`);
      // and so is what Io itself fetches there: what the desktop needs (from Debian) is not had, and that is said, soon
      const began = Date.now();
      const needs = await desktopNeeds(vm.as("root")).then(() => "installed", (e) => String(e.message));
      assert(/could not be installed in the machine .*Debian could not be reached from the machine$/s.test(needs) && Date.now() - began < 60_000, `${Date.now() - began} ms: ${needs}`);
      if (Deno.env.get("IO_TEST_SAY")) console.log(`answered in ${took} ms; ${tried.out.replace(/\n/g, "; ")}; the desktop after ${Date.now() - began} ms: ${needs}`);

      // A machine set up before this: Io's agent as a service that starts after everything else, its card required
      // for the machine to count as online, its network service taking away the rules it did not make.
      const before = await sh("root", `set -e
sed -i -e '/^DefaultDependencies=no$/d' -e '/^Conflicts=shutdown.target$/d' -e '/^Before=shutdown.target$/d' -e 's/^After=.*/After=local-fs.target/' /etc/systemd/system/io-guest.service
sed -i '/optional: true/d' /etc/netplan/50-cloud-init.yaml
rm -f /etc/systemd/networkd.conf.d/io.conf
systemctl daemon-reload
grep -c 'DefaultDependencies\\|optional' /etc/systemd/system/io-guest.service /etc/netplan/50-cloud-init.yaml | tr '\\n' ' '`);
      assertEquals(before.out, "/etc/systemd/system/io-guest.service:0 /etc/netplan/50-cloud-init.yaml:0", before.out);
      await vm.stop();
      // From here on a program of a user is tried ten times a second, as the door's own programs are when they are
      // started again: one that runs says which start of the machine it ran in, and whether what the door does at
      // each start was done there (the rules that close the secrets' port, a user's view of its own programs only).
      const tries: { out: string; err: string }[] = [];
      let watching = true;
      const watcher = (async () => {
        while (watching) {
          void Promise.resolve().then(() => vm.as("visits").spawn(["/bin/sh", "-c", "cat /proc/sys/kernel/random/boot_id; ip rule show | grep -c prohibit; grep -c hidepid /proc/mounts; echo ran"]).output())
            .then((r) => tries.push({ out: dec.decode(r.stdout).trim(), err: dec.decode(r.stderr).trim() }), (e) => tries.push({ out: "", err: String(e?.message ?? e) }));
          await new Promise((r) => setTimeout(r, 100));
        }
      })();
      // Its next start: it starts as it did (the unit and the setting are read when a machine starts: its agent after
      // the rest of the machine's own start), and is given both, for every start after this one. Its network service
      // is told at once, and leaves the rules alone from then on.
      vm = machine();
      await within(vm, 60_000);
      const next = await sh("root", `[ "$(systemctl show -p ActiveEnterTimestampMonotonic --value basic.target)" -le "$(systemctl show -p ExecMainStartTimestampMonotonic --value io-guest.service)" ] && echo as-it-did
systemctl show -p DefaultDependencies --value io-guest.service
grep -c '^DefaultDependencies=no$' /etc/systemd/system/io-guest.service
grep -c 'optional: true' /etc/netplan/50-cloud-init.yaml
grep -c ExecStart /run/systemd/system/systemd-networkd-wait-online.service.d/10-netplan.conf
cat /etc/systemd/networkd.conf.d/io.conf | tr '\\n' ' '; echo
ip -4 -o addr show scope global | wc -l
networkctl reconfigure "$(ls /sys/class/net | grep -v '^lo$' | head -n 1)"; sleep 1; ip rule show | grep -c prohibit
test -e /etc/cloud/cloud-init.disabled && echo off`);
      assertEquals(next.out, "as-it-did\nno\n1\n1\n0\n[Network] ManageForeignRoutingPolicyRules=no \n1\n2\noff", next.out);

      // A machine that starts itself again (root's to do there: its monitor does it without ending) comes up with
      // nothing of what the door does at each start. The door finds Io's agent there to be another start's, ends
      // that machine and starts it anew: set up as at any start.
      const from = said.length, was = (await sh("root", "cat /proc/sys/kernel/random/boot_id")).out;
      await sh("root", "systemctl reboot").catch(() => {});
      let noticed = false;
      for (let i = 0; i < 300 && !noticed; i++) (await new Promise((r) => setTimeout(r, 100)), noticed = said.slice(from).some((l) => l.includes("started itself again")));
      assert(noticed, `a machine that started itself again was not noticed: ${said.slice(from).filter((l) => !/io_uring|sparse=on/.test(l)).join(" | ").slice(0, 400)}`);
      for (let i = 0; i < 100 && vm.health().state === "up"; i++) await new Promise((r) => setTimeout(r, 100));
      let timer: ReturnType<typeof setTimeout> | undefined;
      assertEquals(await Promise.race([vm.ready().then(() => "up"), new Promise((r) => timer = setTimeout(() => r("late"), 60_000))]), "up");
      clearTimeout(timer);
      const anew = await sh("root", "cat /proc/sys/kernel/random/boot_id; ip rule show | grep -c prohibit; grep -c hidepid /proc/mounts; stat -c '%a %G' /tmp/.X11-unix");
      assert(anew.out.split("\n")[0] !== was && /^[0-9a-f-]{36}$/.test(anew.out.split("\n")[0]), anew.out);
      assertEquals(anew.out.split("\n").slice(1).join(" "), "2 1 1770 desk", anew.out);
      // No program of a user ran in a machine whose start was not set up: not while the door was setting a start up
      // (the agent answers before that is done), and not in the machine that had started itself. Each that ran, ran
      // in a start the door had set up; the others were told why not, in the agent's words.
      await new Promise((r) => setTimeout(r, 1500));
      watching = false;
      await watcher;
      const ran = tries.filter((t) => t.out.endsWith("ran")), starts = new Set(ran.map((t) => t.out.split("\n")[0]));
      assert(ran.length >= 20, `${ran.length} of ${tries.length} ran`);
      assertEquals(ran.filter((t) => !/^[0-9a-f-]{36}\n2\n1\nran$/.test(t.out)).map((t) => t.out.replace(/\n/g, " ")).slice(0, 3), []);
      assert(starts.size === 2 && starts.has(anew.out.split("\n")[0]) && starts.has(was), [...starts].join(" "));
      assert(tries.some((t) => /this start of the machine is not set up/.test(t.err)), [...new Set(tries.map((t) => t.err.slice(0, 80)))].join(" | "));
    } finally {
      await vm.stop();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});
