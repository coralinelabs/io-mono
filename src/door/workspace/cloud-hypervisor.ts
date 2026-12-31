// The workspace's backend on a Linux computer that can run a virtual machine (SPEC §12): a small machine under the
// kernel's own hypervisor (KVM), whose monitor (cloud-hypervisor, one static program) runs where a sandbox's programs
// ran before there was a machine: in the sandbox's own network (what the machine sends is turned to Io's gateway
// there), in a bubblewrap container that holds the monitor, its firmware, the machine's own folder and the two
// devices it needs, under io-scope. What the machine's kernel keeps apart inside (its users, their homes, the shared
// folder) is kept apart by a kernel of its own, and a way out of the machine lands in a container that has nothing of
// the person's. The machine is a stock Debian image; Io's own programs are on a read-only disk the door makes at each
// start; what it does at its first start is said on a seed volume (seed.ts). The door reaches it through Io's agent
// inside (src/inside/guest.ts), over the monitor's own channel: a Unix socket in the machine's folder.
import { dirname } from "node:path";
import { INSIDE } from "../../net/gateway.ts";
import { Bwrap, Net, type Sandbox, type Started } from "../sandbox.ts";
import { type Balloon, decide, EMPTY, EVERY, policy, type Reading, short } from "./balloon.ts";
import type { Workspace, WorkspaceHealth, WorkspaceOptions, WorkspaceSnapshot } from "./index.ts";
import { createQcow2Overlay, inspectDisk } from "./qcow2.ts";
import { AGENT, FIRST, GUEST_PORT, NO_LOGINS, PORTABLE_AGENT, PORTABLE_FIRST, PORTABLE_NO_LOGINS, RULES_KEPT, seed, SERVICES, USERS, WAYS } from "./seed.ts";

/** The machine's network card, as the monitor names it and its first start looks for it. */
const MAC = "02:69:6f:00:00:01";
// its one card, by its number: an address that is fixed, like everything about this network. The card is not required
// for the machine to count as online (`optional`): nothing in the machine waits for its network, which the door's
// way in does not use (the stock image's own wait for it is two minutes, and holds up the whole of a first start).
export const NETWORK = `version: 2
ethernets:
  io0:
    match:
      macaddress: "${MAC}"
    optional: true
    dhcp4: false
    dhcp6: false
    accept-ra: false
    link-local: []
    addresses: [${INSIDE.self}/${INSIDE.bits}]
    routes:
      - to: default
        via: ${INSIDE.gateway}
    nameservers:
      addresses: [${INSIDE.names}]
`;
/** The device of a network whose sandbox is a machine of its own: the machine's end of it is the machine's network card. */
const DEVICE = "io0";

// The same for a network whose sandbox is a machine behind a device (a tap, which the machine's monitor is handed
// when it starts): what the machine sends comes in at that device, and is turned to the helper there. The device has
// the two addresses a sandbox knows the gateway by (the model's, and the one names are asked at), so the machine finds
// its way to them. Whatever else the machine sends has nowhere to go on to: it is passed on towards the loopback
// only so that it is refused on the way, at once and in the kernel's own words (a datagram as "nobody listens
// there", which is the one refusal a program that sends datagrams is told of; everything else as "no such
// network"), instead of being dropped in silence. Nothing but the helper's two ports is taken from the machine, and
// what the helper itself asks of a service on the machine goes there.
const guestRules = `
table ip io {
  chain taken {
    type nat hook prerouting priority -100; policy accept;
    iifname "${DEVICE}" meta l4proto tcp redirect to :15001
    iifname "${DEVICE}" udp dport 53 redirect to :15053
  }
  chain turn {
    type nat hook output priority -100; policy accept;
    fib daddr type local return
    ip daddr ${INSIDE.self} return
    meta l4proto tcp redirect to :15001
    udp dport 53 redirect to :15053
  }
  chain arrive {
    type filter hook input priority 0; policy accept;
    iifname != "${DEVICE}" accept
    tcp dport 15001 accept
    udp dport 15053 accept
    ct state established,related accept
    reject with icmp type net-unreachable
  }
  chain through {
    type filter hook forward priority 0; policy drop;
    meta l4proto udp reject with icmp type port-unreachable
    reject with icmp type net-unreachable
  }
  chain leave {
    type filter hook output priority 0; policy accept;
    fib daddr type local accept
    ip daddr ${INSIDE.self} accept
    reject with icmp type net-unreachable
  }
}
table ip6 io {
  chain arrive {
    type filter hook input priority 0; policy accept;
    iifname "${DEVICE}" drop
  }
  chain through {
    type filter hook forward priority 0; policy drop;
  }
  chain leave {
    type filter hook output priority 0; policy accept;
    fib daddr type local accept
    reject
  }
}
`;
const GUEST_SETUP = `ip=$1; nft=$2
"$ip" tuntap add dev ${DEVICE} mode tap vnet_hdr && "$ip" addr add ${INSIDE.gateway}/${INSIDE.bits} dev ${DEVICE} && "$ip" addr add ${INSIDE.names}/32 dev ${DEVICE} &&
  "$ip" link set ${DEVICE} up && "$ip" route add default dev lo || exit 1
echo 1 > /proc/sys/net/ipv4/conf/${DEVICE}/forwarding || exit 1
echo 1 > /proc/sys/net/ipv6/conf/${DEVICE}/disable_ipv6 || exit 1
exec "$nft" -f -`;


const MIB = 1 << 20, GIB = 1 << 30;
/** What a machine is given unless the box says otherwise: half of what the computer has, up to these. */
export const MOST = { cpus: 4, memory: 8 * GIB, disk: 64 * GIB, shared: 2 * GIB } as const;
/**
 * How long a machine may take to answer after it is started: its first start sets it up, later ones are seconds. The
 * one limit there is: the check of a computer (`io wall --vm`) gives a machine the same.
 */
export const BOOT_MS = 300_000;
/** Connections from the machine to the box's sockets that the door carries at once: one more waits its turn in the machine. */
const CARRIED = 128;
/** Connections to one of Io's services in the machine (SERVICES) that the door carries at once: one more is closed. */
const DIALED = 32;
/** What the machine's monitor says reaches the door's log at most so many lines a minute; the rest are counted. */
const SAID = 60;
/** How much of a machine's console is kept: its last so many characters, in memory and in the one file. */
const CONSOLE = 256 << 10;
/** A console's stream read to its end, or 5 s, whichever comes first: a stream that never ends holds nothing up. */
const lastWords = (drained: Promise<unknown>) => new Promise<void>((r) => {
  const t = setTimeout(r, 5000);
  void drained.then(() => (clearTimeout(t), r()));
});
/** ...and how much of it is said when a machine did not come up: its last lines, each cut at a width. */
const LAST = { lines: 8, width: 160 };

/**
 * What a machine wrote to its console, as plain characters: printable ASCII and line ends. What steers a terminal (an
 * escape, and what it begins) and every other character are left out: these are the machine's words, and are shown
 * on the person's terminal and kept in a file the person reads.
 */
// deno-lint-ignore no-control-regex -- the characters that steer a terminal are what is taken out
const ESCAPES = /\x1b\[[0-?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-_]?/g;
const plainOf = (text: string) => text.replace(ESCAPES, "").replace(/\r\n?/g, "\n").replace(/\t/g, " ").replace(/[^\n\x20-\x7e]/g, "");

// How Io's agent is started in the machine: a file on the disk of Io's programs, so that it is this Io's way.
const LAUNCH = `#!/bin/sh
# Io's agent in this machine, started the way the Io on the computer says (this disk is made by its door).
exec /opt/io/deno run --quiet --unstable-vsock --allow-net --allow-run --allow-read --allow-write --allow-env --allow-sys /opt/io/guest.ts --port ${GUEST_PORT} ${
  Object.entries(WAYS).map(([name, w]) => `--way ${name}:${w.path}:${w.user}${"group" in w && w.group ? `:${w.group}` : ""}`).join(" ")
} ${Object.entries(SERVICES).map(([name, s]) => `--service ${name}:${s.path}:${s.user}`).join(" ")}
`;

// ...and for a lab's machine whose Io's programs include the static agent (tools/io-guest.c, as `io-guest`): that
// one where it is there (Debian, Ubuntu, Fedora, Alpine musl, ...; x86_64 and aarch64), else the same as LAUNCH.
const LAUNCH_STATIC = `#!/bin/sh
# Io's agent in this machine, started the way the Io on the computer says (this disk is made by its door).
ARGS="--port ${GUEST_PORT} ${
  Object.entries(WAYS).map(([name, w]) => `--way ${name}:${w.path}:${w.user}${"group" in w && w.group ? `:${w.group}` : ""}`).join(" ")
} ${Object.entries(SERVICES).map(([name, s]) => `--service ${name}:${s.path}:${s.user}`).join(" ")}"
if [ -x /opt/io/io-guest ]; then
  exec /opt/io/io-guest $ARGS
fi
exec /opt/io/deno run --quiet --unstable-vsock --allow-net --allow-run --allow-read --allow-write --allow-env --allow-sys /opt/io/guest.ts $ARGS
`;

// What root does in the machine at each of its starts, before any program of a user runs there: a user sees its own
// programs only; the gateway's port for secrets that are bound to a host is the person's own agent's to call, and
// root's, and no other user's, the agents it sets up beside itself among them (rules for the machine's routes, by the
// number of the user a connection is made by: the stock image has no firewall, and its ip has this); and Io's command
// for those agents is where a shell finds it (SPEC §13). And what
// the seed says at a first start is said again here, as this Io says it, for a machine set up before: Io's agent as
// its service, and the network's setting. Those two are read when a machine starts, so a machine set up before
// starts once more as it did, and from then on as this Io says.
const EACH_START = `set -eu
mount -o remount,hidepid=invisible /proc
# Io's agent, as its service: started before the machine's network and whether or not there is one, and the kernel's
# last choice when memory runs out (the one that runs now is set so at once)
${AGENT}
choom -n -1000 -p "$(systemctl show -p MainPID --value io-guest.service)" > /dev/null
# the machine's network, as the door says it: its card is not required for the machine to count as online
cat > /etc/netplan/50-cloud-init.yaml.new << 'IO_NETWORK'
network:
${NETWORK.replace(/\n+$/, "").split("\n").map((l) => "  " + l).join("\n")}
IO_NETWORK
chmod 0600 /etc/netplan/50-cloud-init.yaml.new
mv /etc/netplan/50-cloud-init.yaml.new /etc/netplan/50-cloud-init.yaml
# its network service leaves the rules below alone (it would take them away each time it sets the card up; one that
# was started before it was told so is started again, once)
if ! printf '${RULES_KEPT.text}' | cmp -s - ${RULES_KEPT.path}; then
  install -d -m 0755 ${RULES_KEPT.path.slice(0, RULES_KEPT.path.lastIndexOf("/"))}
  printf '${RULES_KEPT.text}' > ${RULES_KEPT.path}
  systemctl try-restart systemd-networkd.service
fi
# cloud-init is off for good (a first start's own turns itself off at its end: not here, while it runs, for a stage
# of it that is skipped is one its others wait for)
systemctl is-active --quiet cloud-init-main.service || touch /etc/cloud/cloud-init.disabled
# nobody logs in, and no user but root and cora has a manager of its own: every program of another user is one Io's
# agent started (seed.ts says how)
${NO_LOGINS}
# the X server's sockets are made where the desktop's user alone writes (and root): no user takes its numbers first
rm -rf /tmp/.X11-unix
install -d -o root -g desk -m 1770 /tmp/.X11-unix
# the shared folder's disk is there before any agent is (the machine mounts it by itself, in its own time)
mountpoint -q /shared || mount /shared
# (it is made with a folder of root's for a checker's leftovers: no agent's to see)
rmdir /shared/lost+found 2> /dev/null || true
for range in 1-${USERS.cora - 1} ${USERS.cora + 1}-4294967294; do
  ip rule show | grep -q "uidrange $range ipproto tcp dport ${INSIDE.secrets} " ||
    ip rule add priority 90 uidrange "$range" ipproto tcp dport ${INSIDE.secrets} to ${INSIDE.gateway}/32 prohibit
done
ln -sfn /opt/io/io-agent /usr/local/bin/io-agent
`;

// The same for a machine of another image than the kit's own (a lab's image: Debian, Fedora, Alpine, ...): what the
// stock image has is not taken for granted, and a step that image has no tool for is passed over. The secrets port's
// rule is the one above, for the same users. Used only when the workspace is given an image or a kernel of its own
// (WorkspaceOptions.image, .kernel): the person's workspace runs EACH_START.
const PORTABLE_NETWORK = NETWORK.replace("- to: default", "- to: 0.0.0.0/0");
const PORTABLE_EACH_START = `set -eu
mount -o remount,hidepid=invisible /proc 2>/dev/null || true
if [ -f /sys/fs/selinux/enforce ]; then setenforce 0 2>/dev/null || true; fi
# Io's agent, as its service: started before the machine's network and whether or not there is one
${PORTABLE_AGENT}
if command -v systemctl >/dev/null 2>&1 && command -v choom >/dev/null 2>&1; then
  pid=$(systemctl show -p MainPID --value io-guest.service 2>/dev/null || true)
  [ -n "$pid" ] && [ "$pid" != "0" ] && choom -n -1000 -p "$pid" > /dev/null 2>&1 || true
fi
# Distro-agnostic guest networking: netplan (Debian/Ubuntu), direct ip+resolv.conf (Fedora/Arch/Alpine)
if [ -d /etc/netplan ]; then
  cat > /etc/netplan/50-cloud-init.yaml.new << 'IO_NETWORK'
network:
${PORTABLE_NETWORK.replace(/\n+$/, "").split("\n").map((l) => "  " + l).join("\n")}
IO_NETWORK
  chmod 0600 /etc/netplan/50-cloud-init.yaml.new
  mv /etc/netplan/50-cloud-init.yaml.new /etc/netplan/50-cloud-init.yaml
fi
if command -v systemctl >/dev/null 2>&1 && [ -d /etc/systemd ]; then
  if ! printf '${RULES_KEPT.text}' | cmp -s - ${RULES_KEPT.path} 2>/dev/null; then
    mkdir -p ${RULES_KEPT.path.slice(0, RULES_KEPT.path.lastIndexOf("/"))} && chmod 0755 ${RULES_KEPT.path.slice(0, RULES_KEPT.path.lastIndexOf("/"))}
    printf '${RULES_KEPT.text}' > ${RULES_KEPT.path}
    systemctl try-restart systemd-networkd.service 2>/dev/null || true
  fi
fi
# Ensure primary NIC (matching MAC ${MAC}) always has static IP/route/DNS even on Fedora/Alpine/minimal images
nic=""
for d in /sys/class/net/*; do
  [ -r "$d/address" ] || continue
  if [ "$(cat "$d/address" 2>/dev/null)" = "${MAC}" ]; then nic=$(basename "$d"); break; fi
done
if [ -n "$nic" ]; then
  ip link set "$nic" up 2>/dev/null || true
  ip addr show dev "$nic" 2>/dev/null | grep -q "${INSIDE.self}/" || ip addr add ${INSIDE.self}/${INSIDE.bits} dev "$nic" 2>/dev/null || true
  ip route replace default via ${INSIDE.gateway} dev "$nic" 2>/dev/null || true
  if [ ! -L /etc/resolv.conf ] || ! grep -q "${INSIDE.names}" /etc/resolv.conf 2>/dev/null; then
    rm -f /etc/resolv.conf 2>/dev/null || true
    printf 'nameserver ${INSIDE.names}\\noptions timeout:5 attempts:2\\n' > /etc/resolv.conf 2>/dev/null || true
  fi
fi
# cloud-init is off for good
if [ -d /etc/cloud ]; then
  if ! command -v systemctl >/dev/null 2>&1 || ! systemctl is-active --quiet cloud-init-main.service 2>/dev/null; then
    touch /etc/cloud/cloud-init.disabled 2>/dev/null || true
  fi
fi
${PORTABLE_NO_LOGINS}
rm -rf /tmp/.X11-unix
mkdir -p /tmp/.X11-unix && chown root:desk /tmp/.X11-unix 2>/dev/null || true
chmod 1770 /tmp/.X11-unix 2>/dev/null || true
if ! mountpoint -q /shared 2>/dev/null; then
  mount /shared 2>/dev/null || mount LABEL=IOSHARED /shared 2>/dev/null || {
    dev=$(blkid -L IOSHARED 2>/dev/null || findfs LABEL=IOSHARED 2>/dev/null || true)
    [ -n "$dev" ] && mount "$dev" /shared 2>/dev/null || true
  }
fi
rmdir /shared/lost+found 2> /dev/null || true
if command -v ip >/dev/null 2>&1; then
  for range in 1-${USERS.cora - 1} ${USERS.cora + 1}-4294967294; do
    ip rule show 2>/dev/null | grep -q "uidrange $range ipproto tcp dport ${INSIDE.secrets} " ||
      ip rule add priority 90 uidrange "$range" ipproto tcp dport ${INSIDE.secrets} to ${INSIDE.gateway}/32 prohibit 2>/dev/null || true
  done
fi
if [ -e /opt/io/io-agent ]; then
  mkdir -p /usr/local/bin
  ln -sfn /opt/io/io-agent /usr/local/bin/io-agent
fi
`;

/** What this backend is made of, in the folder tools/vm-fetch.sh fills: the monitor, its firmware, the image. */
const KIT = { vmm: "vmm", firmware: "firmware", image: "image.raw" } as const;

export interface VmLimits {
  cpus?: number;
  memory?: number;
  disk?: number;
}

/** What the computer has, halved, up to the most a machine is given. */
export function limits(o: VmLimits = {}): Required<VmLimits> {
  const threads = navigator.hardwareConcurrency || 2, memory = Deno.systemMemoryInfo().total;
  const whole = (n: number | undefined, d: number, least: number, what: string) => {
    if (n === undefined) return d;
    if (!Number.isInteger(n) || n < least) throw new Error(`a machine's ${what} is a whole number, at least ${least}`);
    return n;
  };
  return {
    cpus: whole(o.cpus, Math.max(1, Math.min(MOST.cpus, threads >> 1)), 1, "processors"),
    memory: whole(o.memory, Math.max(GIB, Math.min(MOST.memory, Math.floor(memory / 2 / MIB) * MIB)), 512 * MIB, "memory"),
    disk: whole(o.disk, MOST.disk, 8 * GIB, "disk"),
  };
}

const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = (b: Uint8Array) => {
  let s = "";
  for (let at = 0; at < b.length; at += 0x8000) s += String.fromCharCode(...b.subarray(at, at + 0x8000));
  return btoa(s);
};
/** One piece of a program's output, as it comes off the machine: at most 36 KiB (48 KiB in base64), looked at before it is decoded. */
function piece(s: string): Uint8Array {
  if (s.length > (48 << 10)) throw new Error("a piece of the workspace's output is larger than 36 KiB");
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

/**
 * One output of a program in the machine. An agent's task (`bounded`) holds two pieces at most: a third waits until
 * its reader has taken one, and the machine's connection is not read meanwhile, so that a slow reader slows the task
 * and nothing piles up here (SPEC §12). Once the program is asked to end, nothing waits: what fits is kept, the rest
 * let go. A reader that gives the output up lets its pieces go, and the other output is read on.
 */
function output(bounded: boolean) {
  let to!: ReadableStreamDefaultController<Uint8Array>, room: (() => void) | undefined, gone = false, ending = false;
  const stream = new ReadableStream<Uint8Array>({
    start: (c) => void (to = c),
    pull: () => room?.(),
    cancel: () => (gone = true, room?.()),
  }, bounded ? { highWaterMark: 2 } : undefined);
  const full = () => bounded && (to.desiredSize ?? 0) <= 0;
  return {
    stream,
    async put(bytes: Uint8Array): Promise<void> {
      if (full() && !gone && !ending) await new Promise<void>((r) => room = r);
      room = undefined;
      if (!gone && !full()) to.enqueue(bytes);
    },
    end: () => (ending = true, room?.()),
    close: () => void (!gone && to.close()),
  };
}
const exists = (p: string) => Deno.stat(p).then(() => true, () => false);
function hostCommand(command: string, options: Deno.CommandOptions): Deno.Command {
  return new Deno.Command(command, {
    ...options, clearEnv: true, env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", ...options.env },
  });
}

/** Names staged into /opt/io are single files. guest.sh is generated by the backend. */
export function checkOptName(name: string): void {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/.test(name) || name === "guest.sh") {
    throw new Error(`"${name}" is no name for one of Io's programs`);
  }
}

export function checkServiceName(name: string, reach: string): void {
  if (typeof name !== "string" || !/^[a-z-]{1,24}$/.test(name) || !reach) throw new Error("not a service's name");
}

type CloudOptions = WorkspaceOptions & {
  /** Trusted directory containing the snapshot and its ancestors. Defaults to the restored folder itself. */
  snapshotRoot?: string;
};

const snapshotId = (id: unknown) =>
  typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) && !id.includes("..");
const snapshotPath = (path: unknown) =>
  typeof path === "string" && path.startsWith("/") && path !== "/" && !path.includes("..") &&
  !/[\\,\p{Cc}]/u.test(path);

async function snapshotDirectory(path: string, root: string): Promise<string> {
  if (!snapshotPath(path)) throw new Error("invalid snapshot directory");
  const real = await Deno.realPath(path);
  if (!snapshotPath(real) || (real !== root && !real.startsWith(root + "/")) || !(await Deno.stat(real)).isDirectory) {
    throw new Error("snapshot directory outside the allowed root");
  }
  return real;
}

/** Every host mount comes from the caller's trusted roots. Metadata never supplies a root of its own. */
async function restoreMeta(restore: string, options: CloudOptions): Promise<WorkspaceSnapshot> {
  const root = await Deno.realPath(options.snapshotRoot ?? restore);
  if (!snapshotPath(root)) throw new Error("invalid snapshot root");
  const dir = await snapshotDirectory(await Deno.realPath(restore), root);
  const path = `${dir}/meta.json`;
  const info = await Deno.lstat(path);
  if (!info.isFile || info.size > 1024 * 1024) throw new Error("invalid snapshot metadata file");
  const meta: WorkspaceSnapshot = JSON.parse(await Deno.readTextFile(path));
  const fields = ["id", "dir", "diskFile", "baseDir", "baseFile", "ancestors", "hasSeed", "memory", "cpus", "created"];
  if (
    !meta || typeof meta !== "object" || Object.keys(meta).some((key) => !fields.includes(key)) ||
    !snapshotId(meta.id) || !snapshotPath(meta.dir) ||
    typeof meta.diskFile !== "string" || !/^[A-Za-z0-9._-]+\.(raw|qcow2)$/.test(meta.diskFile) || meta.diskFile.includes("..") ||
    !Number.isSafeInteger(meta.memory) || meta.memory < 1 || !Number.isSafeInteger(meta.cpus) || meta.cpus < 1 ||
    typeof meta.created !== "string" || !Number.isFinite(Date.parse(meta.created)) ||
    (meta.hasSeed !== undefined && typeof meta.hasSeed !== "boolean") ||
    (meta.ancestors !== undefined && !Array.isArray(meta.ancestors))
  ) throw new Error("invalid snapshot metadata");

  if (meta.baseDir !== undefined || meta.baseFile !== undefined) {
    if (
      typeof meta.baseDir !== "string" || typeof meta.baseFile !== "string" ||
      !/^[A-Za-z0-9._-]+$/.test(meta.baseFile) || meta.baseFile === "." || meta.baseFile.includes("..")
    ) throw new Error("invalid snapshot base");
    const baseRoot = options.image ? dirname(await Deno.realPath(options.image)) : await Deno.realPath(options.kit);
    if (!snapshotPath(baseRoot)) throw new Error("invalid snapshot base root");
    meta.baseDir = await snapshotDirectory(meta.baseDir, baseRoot);
  }
  const ids = new Set([meta.id]);
  for (const anc of meta.ancestors ?? []) {
    if (!anc || typeof anc !== "object" || Object.keys(anc).length !== 2 || !snapshotId(anc.id) || ids.has(anc.id)) {
      throw new Error("invalid snapshot ancestor");
    }
    anc.dir = await snapshotDirectory(anc.dir, root);
    ids.add(anc.id);
  }
  for (const name of [meta.diskFile, "shared.img", "opt.img", "opt.list", "seed.img"]) {
    // Neither a source nor a reused destination may be a link, even a dangling one.
    for (const folder of [dir, options.dir]) {
      try {
        if (!(await Deno.lstat(`${folder}/${name}`)).isFile) throw new Error("invalid snapshot file");
      } catch (e) {
        if (!(e instanceof Deno.errors.NotFound) || (folder === dir && name === meta.diskFile)) throw e;
      }
    }
  }
  return { ...meta, dir };
}

const quiet = async (cmd: string, args: string[]) => {
  const out = await hostCommand(cmd, { args, stdin: "null", stdout: "null", stderr: "piped" }).output();
  if (!out.success) throw new Error(`${cmd.split("/").pop()} failed: ${dec.decode(out.stderr).trim().slice(0, 300)}`);
};
async function tool(name: string): Promise<string> {
  for (const dir of ["/usr/sbin", "/sbin", "/usr/bin", "/bin"]) if (await exists(`${dir}/${name}`)) return `${dir}/${name}`;
  throw new Error(`this computer has no ${name}: a workspace's disks cannot be made without it`);
}

/** Where the head of an HTTP answer ends (its blank line, CR LF CR LF), looked for from `from` in the first `to` bytes; -1: not there. */
function headEnd(b: Uint8Array, from: number, to: number): number {
  for (let i = from; i + 3 < to; i++) if (b[i] === 13 && b[i + 1] === 10 && b[i + 2] === 13 && b[i + 3] === 10) return i;
  return -1;
}

/**
 * One request to a machine's monitor on its API's socket (cloud-hypervisor's REST API: HTTP/1.1 on a Unix socket,
 * `docs/api.md`), and its answer: the status and the body. An answer that has not come in 5 s, or is larger than
 * 256 KiB, is none.
 */
export async function monitorApi(path: string, method: "GET" | "PUT", what: string, body?: unknown): Promise<{ status: number; body: string }> {
  const conn = await Deno.connect({ transport: "unix", path });
  const late = setTimeout(() => {
    try {
      conn.close();
    } catch { /* closed */ }
  }, 5000);
  try {
    const data = body === undefined ? "" : JSON.stringify(body);
    const request = enc.encode(`${method} /api/v1/${what} HTTP/1.1\r\nHost: localhost\r\nAccept: application/json\r\n${body === undefined ? "" : `Content-Type: application/json\r\nContent-Length: ${enc.encode(data).length}\r\n`}\r\n${data}`);
    for (let at = 0; at < request.length;) at += await conn.write(request.subarray(at));
    // (what came is kept in a buffer that doubles as it fills, and the end of its head is looked for only in what came
    // last, with the three bytes before it: an answer that comes a byte at a time costs as little as one that comes at once)
    let got = new Uint8Array(4096), size = 0, head = -1, want = 0;
    for (const buf = new Uint8Array(65536);;) {
      const n = await conn.read(buf);
      if (n === null) break;
      if (size + n > 256 << 10) throw new Error("its answer is larger than 256 KiB");
      if (size + n > got.length) {
        const more = new Uint8Array(Math.min(256 << 10, Math.max(got.length * 2, size + n)));
        more.set(got.subarray(0, size));
        got = more;
      }
      got.set(buf.subarray(0, n), size);
      const from = Math.max(0, size - 3);
      size += n;
      if (head < 0) {
        if ((head = headEnd(got, from, size)) < 0) continue;
        // (what it says before its body is plain ASCII, and is read once)
        const length = /\r\ncontent-length:\s*(\d+)/i.exec(dec.decode(got.subarray(0, head)));
        if (!length) break;
        want = +length[1];
      }
      if (size - head - 4 >= want) break;
    }
    const status = /^HTTP\/1\.[01] (\d{3}) /.exec(dec.decode(got.subarray(0, Math.min(64, size))));
    if (!status || head < 0) throw new Error("it gave no answer");
    return { status: +status[1], body: dec.decode(got.subarray(head + 4, size)) };
  } catch (e) {
    throw e instanceof Deno.errors.BadResource || e instanceof Deno.errors.Interrupted ? new Error("it gave no answer in time") : e;
  } finally {
    clearTimeout(late);
    try {
      conn.close();
    } catch { /* closed */ }
  }
}

/** Read a Linux /proc file even when Deno lacks full `--allow-all` (e.g. after hardenProcess revokes `--allow-ffi`). */
export async function readProcFile(path: string): Promise<string> {
  try {
    return await Deno.readTextFile(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotCapable) {
      const out = await hostCommand("/bin/cat", {
        args: [path],
        stdin: "null",
        stdout: "piped",
        stderr: "null",
      }).output().catch(() => undefined);
      if (out?.success) return dec.decode(out.stdout);
    }
    return "";
  }
}

/** For how much of the last 10 s some of the computer's programs waited on memory (in %), where its kernel says it. */
async function pressure(): Promise<{ stalled?: number }> {
  const said = /^some avg10=(\d+(?:\.\d+)?) /m.exec(await readProcFile("/proc/pressure/memory"));
  return said ? { stalled: +said[1] } : {};
}

/** Whole lines from a connection, each at most `most` long. */
async function* linesOf(conn: Deno.Conn, most: number): AsyncGenerator<string> {
  let rest = new Uint8Array(0);
  const buf = new Uint8Array(65536);
  for (;;) {
    const n = await conn.read(buf).catch(() => null);
    if (n === null) return;
    const all = new Uint8Array(rest.length + n);
    all.set(rest), all.set(buf.subarray(0, n), rest.length);
    let from = 0;
    for (let nl = all.indexOf(10, from); nl >= 0; nl = all.indexOf(10, from)) {
      yield dec.decode(all.subarray(from, nl));
      from = nl + 1;
    }
    rest = all.slice(from);
    if (rest.length > most) return;
  }
}

export class CloudHypervisor implements Workspace {
  readonly kind = "a machine of its own (its own kernel), under the computer's hypervisor";
  /** On the host: the machine's folder (its disks, and `run` with its sockets). */
  readonly dir: string;
  #net: Net;
  #o: CloudOptions;
  #kit: { vmm: string; firmware: string; image: string };
  #limits: Required<VmLimits>;
  #health: WorkspaceHealth = { state: "stopped", since: Date.now() };
  #netUp = false;
  #child?: Deno.ChildProcess;
  #up = false;
  #stopped = false;
  #pause = 1000;
  #down = new Set<() => void>();
  #said: (line: string) => void;
  #first = false;
  #waiting: (() => void)[] = [];
  #hooks: (() => Promise<void>)[] = [];
  #gone = new WeakSet<Deno.ChildProcess>(); // (monitors that have ended)
  #served = new Map<string, Deno.Listener>(); // (the sockets on the computer for services in the machine, by name)
  #raw = ""; // the machine's console as it came, the last of it (twice what is kept: what steers a terminal is taken out later)
  #drained: Promise<unknown> = Promise.resolve(); // the console's stream of this start of the machine, read to its end
  #kept = { changed: false, at: 0, last: Promise.resolve() as Promise<unknown> }; // the console's file: whether it is behind, when it was last written
  #words = { since: 0, lines: 0, dropped: 0 }; // what was said in the door's log of the machine in this minute
  #prepared = false;
  #carryFailed = 0; // (when a call from the machine could last not be carried: said once a minute at most)
  #diskFile = "disk.raw";
  #diskFmt: "raw" | "qcow2" = "raw";
  #baseDir?: string;
  #baseFile?: string;
  #snapMeta?: WorkspaceSnapshot;
  /** A lab's workspace: an image or a kernel of its own, set up by the PORTABLE_ scripts (the person's: the kit's image, by Io's own). */
  readonly #portable: boolean;

  constructor(o: CloudOptions) {
    this.dir = o.dir;
    this.#o = o;
    const baseImage = o.image ?? `${o.kit}/${KIT.image}`;
    this.#kit = { vmm: `${o.kit}/${KIT.vmm}`, firmware: `${o.kit}/${KIT.firmware}`, image: baseImage };
    this.#portable = o.image !== undefined || o.kernel !== undefined;
    this.#limits = limits(o.limits);
    this.#said = o.said ?? ((l) => console.error(l));
    // its network: the sandbox's own, set up for a machine behind a device of its own
    this.#net = new Net(o.network, o.tools, { reach: o.reach, guest: { address: INSIDE.self, setup: GUEST_SETUP, rules: guestRules } });
    // (a network that went away took the machine's way out with it: the monitor is ended, and the machine started again)
    this.#net.whenDown(() => this.#end());
    // (the machine has no other time to go by, and a computer that slept leaves it behind)
    Deno.unrefTimer(setInterval(() => this.#up && void this.clock().catch(() => {}), 300_000));
  }

  health(): WorkspaceHealth {
    return { ...this.#health };
  }

  #state(state: WorkspaceHealth["state"], said?: string): void {
    this.#health = { state, since: Date.now(), ...(said ? { said } : {}) };
  }

  get #sock(): string {
    return `${this.dir}/run/vsock.sock`;
  }

  /**
   * Makes what is missing: the workspace's disk (CoW QCOW2 overlay or sparse raw copy, or restored from a golden
   * snapshot), the shared folder's own disk, the seed for a first start, and the disk of Io's programs as they are now.
   */
  /** The seed of a first start: Io's own for the kit's image, the portable one (and its shell and name) for a lab's. */
  #seed(): Uint8Array {
    return this.#portable
      ? seed(crypto.randomUUID(), PORTABLE_NETWORK, { portable: true, shell: this.#o.guestShell, hostname: this.#o.hostname })
      : seed(crypto.randomUUID(), NETWORK);
  }

  async prepare(): Promise<void> {
    const opt = Object.keys(this.#o.opt).sort();
    for (const name of opt) checkOptName(name);
    if (!await Deno.stat(this.#kit.vmm).then((s) => s.isFile, () => false)) {
      throw new Error(`${this.#kit.vmm} is missing: a workspace's machine needs its monitor (tools/vm-fetch.sh ${this.#o.kit} fetches it)`);
    }
    if (!this.#o.restore && !this.#o.kernel && !await Deno.stat(this.#kit.firmware).then((s) => s.isFile, () => false)) {
      throw new Error(`${this.#kit.firmware} is missing: a workspace's machine needs its firmware (tools/vm-fetch.sh ${this.#o.kit} fetches it)`);
    }
    await Deno.mkdir(`${this.dir}/run`, { recursive: true, mode: 0o700 });
    await Deno.chmod(this.dir, 0o700);
    if (enc.encode(this.#sock).length + 4 > 107) throw new Error(`${this.dir} is too long a path for a machine's sockets`);

    if (this.#o.restore) {
      // Restore mode: create a tiny 256 KiB CoW QCOW2 overlay backed by the snapshot's frozen disk,
      // plus sparse copies of shared.img and opt.img so Cloud Hypervisor's snapshot config paths (/vm/...) match!
      const meta = await restoreMeta(this.#o.restore, this.#o);
      const { dir: snapDir, id: snapId } = meta;
      this.#snapMeta = meta;
      this.#diskFile = meta.diskFile;
      this.#diskFmt = meta.diskFile.endsWith(".qcow2") ? "qcow2" : "raw";
      this.#baseDir = meta.baseDir;
      this.#baseFile = meta.baseFile;
      const snapDiskHost = `${snapDir}/${meta.diskFile}`;
      const dstDisk = `${this.dir}/${meta.diskFile}`;
      if (!await exists(dstDisk)) {
        if (this.#diskFmt === "qcow2") {
          const info = await inspectDisk(snapDiskHost);
          await createQcow2Overlay({
            destPath: dstDisk,
            backingPath: `/snaps/${snapId}/${meta.diskFile}`,
            backingFormat: info.format,
            virtualSize: Math.max(this.#limits.disk, info.virtualSize),
          });
        } else {
          await quiet(await tool("cp"), ["--sparse=always", "--reflink=auto", "--", snapDiskHost, dstDisk]);
          await Deno.chmod(dstDisk, 0o600);
        }
      }
      // Read-only artifacts (opt.img, seed.img) can be hardlinked at 0 bytes & <0.1ms; fallback to sparse copy across filesystems
      for (const roFile of ["opt.img", "opt.list", "seed.img"]) {
        if (await exists(`${snapDir}/${roFile}`) && !await exists(`${this.dir}/${roFile}`)) {
          try {
            await Deno.link(`${snapDir}/${roFile}`, `${this.dir}/${roFile}`);
          } catch {
            await quiet(await tool("cp"), ["--sparse=always", "--reflink=auto", "--", `${snapDir}/${roFile}`, `${this.dir}/${roFile}`]);
            await Deno.chmod(`${this.dir}/${roFile}`, 0o600);
          }
        }
      }
      if (await exists(`${snapDir}/shared.img`) && !await exists(`${this.dir}/shared.img`)) {
        await quiet(await tool("cp"), ["--sparse=always", "--reflink=auto", "--", `${snapDir}/shared.img`, `${this.dir}/shared.img`]);
        await Deno.chmod(`${this.dir}/shared.img`, 0o600);
      }
      this.#first = false;
      this.#prepared = true;
      return;
    }

    if (!await Deno.stat(this.#kit.image).then((s) => s.isFile, () => false)) {
      throw new Error(`${this.#kit.image} is missing: a workspace's machine needs its image (tools/vm-fetch.sh ${this.#o.kit} fetches it)`);
    }
    const imgReal = await Deno.realPath(this.#kit.image);
    const info = await inspectDisk(imgReal);
    // (copy-on-write over a base image is a lab's, or asked for: the person's workspace is a whole disk of its own,
    // whatever the kit's image says of itself in its first bytes)
    const useCow = this.#o.cow ?? (this.#portable && info.format === "qcow2");
    this.#diskFile = useCow ? "disk.qcow2" : "disk.raw";
    this.#diskFmt = useCow ? "qcow2" : "raw";
    const slash = imgReal.lastIndexOf("/");
    this.#baseDir = imgReal.slice(0, slash);
    this.#baseFile = imgReal.slice(slash + 1);

    const disk = `${this.dir}/${this.#diskFile}`;
    // A seed still there is a first start that did not finish (it is taken away only once the machine said its first
    // start is done, and written to its disk): nothing of the person's is on that disk yet, and it is made anew.
    // (Asked of what an earlier run left: a disk this one made a moment ago has its seed, and is no such thing.)
    if (!this.#prepared && await exists(disk) && await exists(`${this.dir}/seed.img`)) {
      this.#said("door: the workspace's machine was stopped before its first start was done: it is set up anew");
      await Deno.remove(disk);
    }
    if (!await exists(disk)) {
      if (useCow) {
        await createQcow2Overlay({
          destPath: disk,
          backingPath: `/base/${this.#baseFile}`,
          backingFormat: info.format,
          virtualSize: Math.max(this.#limits.disk, info.virtualSize),
        });
        await Deno.writeFile(
          `${this.dir}/seed.img`,
          this.#seed(),
          { mode: 0o600 },
        );
      } else {
        // whole or not at all: a copy that was cut short is never taken for a disk
        const tmp = `${disk}.new`;
        await Deno.remove(tmp).catch(() => {});
        await quiet(await tool("cp"), ["--sparse=always", "--reflink=auto", "--", imgReal, tmp]);
        await Deno.truncate(tmp, Math.max(this.#limits.disk, (await Deno.stat(tmp)).size));
        await Deno.chmod(tmp, 0o600);
        await Deno.writeFile(
          `${this.dir}/seed.img`,
          this.#seed(),
          { mode: 0o600 },
        );
        await Deno.rename(tmp, disk);
      }
    }
    this.#first = await exists(`${this.dir}/seed.img`);
    this.#prepared = true;
    const shared = `${this.dir}/shared.img`;
    if (!await exists(shared)) {
      const tmp = `${shared}.new`;
      await Deno.remove(tmp).catch(() => {});
      await (await Deno.open(tmp, { create: true, write: true, mode: 0o600 })).close();
      await Deno.truncate(tmp, MOST.shared);
      await quiet(await tool("mke2fs"), ["-q", "-F", "-t", "ext4", "-L", "IOSHARED", "-m", "0", "-E", "root_owner=0:0", tmp]);
      await Deno.rename(tmp, shared);
    }
    await this.#opt(opt);
  }

  /** Io's own programs, as a read-only disk: made anew whenever one of them is another than before. */
  async #opt(names: string[]): Promise<void> {
    const parts: string[] = [];
    let size = 0;
    for (const n of names) {
      const s = await Deno.stat(this.#o.opt[n]);
      size += s.size;
      parts.push(`${n} ${s.size} ${s.mtime?.getTime() ?? 0} ${await Deno.realPath(this.#o.opt[n])}`);
    }
    const launch = names.includes("io-guest") ? LAUNCH_STATIC : LAUNCH;
    parts.push(`guest.sh ${launch}`);
    const is = parts.join("\n"), img = `${this.dir}/opt.img`, note = `${this.dir}/opt.list`;
    if (await exists(img) && await Deno.readTextFile(note).catch(() => "") === is) return;
    const stage = `${this.dir}/opt.new`, tmp = `${img}.new`;
    await Deno.remove(stage, { recursive: true }).catch(() => {});
    await Deno.mkdir(stage, { mode: 0o755 });
    for (const n of names) {
      await Deno.copyFile(this.#o.opt[n], `${stage}/${n}`);
      await Deno.chmod(`${stage}/${n}`, n.includes(".") ? 0o644 : 0o755);
    }
    await Deno.writeTextFile(`${stage}/guest.sh`, launch, { mode: 0o755 });
    await Deno.remove(tmp).catch(() => {});
    await quiet(await tool("mke2fs"), ["-q", "-F", "-t", "ext4", "-L", "IOOPT", "-m", "0", "-E", "root_owner=0:0", "-d", stage, tmp, `${Math.ceil((size * 1.2 + 24 * MIB) / MIB)}M`]);
    await Deno.chmod(tmp, 0o600);
    await Deno.rename(tmp, img);
    await Deno.writeTextFile(note, is);
    await Deno.remove(stage, { recursive: true }).catch(() => {});
  }

  /**
   * Starts the machine; from then on it is kept up until `stop` (one that stops, or does not answer, is started
   * again after a pause that grows to a minute). Resolves when Io's agent in it has answered for the first time.
   */
  async start(): Promise<void> {
    await this.prepare();
    if (!this.#netUp) {
      await this.#net.start();
      this.#netUp = true;
    }
    this.#state("starting");
    this.#try();
    await this.ready();
  }

  /** Resolves when the machine is up (at once, if it is). */
  ready(): Promise<void> {
    return this.#up ? Promise.resolve() : new Promise((r) => this.#waiting.push(r));
  }

  /** `fn` is run each time the machine has come up, before anything is told that it is (what its programs need there first). */
  whenUp(fn: () => Promise<void>): void {
    this.#hooks.push(fn);
  }

  /** Ends the monitor (its network went away): the machine is started again like one that stopped. */
  #end(): void {
    try {
      this.#child?.kill();
    } catch { /* ended */ }
  }

  /** A line for the door's log about the machine: 60 a minute, the rest counted (what runs in the machine can cause them). */
  #say(line: string): void {
    const w = this.#words;
    if (Date.now() - w.since >= 60_000) {
      if (w.dropped) this.#said(`door: the workspace's machine: (${w.dropped} more lines in that minute, not kept)`);
      (w.since = Date.now(), w.lines = 0, w.dropped = 0);
    }
    if (++w.lines > SAID) return void w.dropped++;
    this.#said(`door: ${line}`);
  }

  /** The machine's console, the last of it, as plain characters (whole lines, but for one longer than all that is kept). */
  console(): string {
    const text = plainOf(this.#raw);
    if (text.length <= CONSOLE) return text;
    const cut = text.slice(-CONSOLE), nl = cut.indexOf("\n");
    return nl >= 0 && nl < cut.length - 1 ? cut.slice(nl + 1) : cut;
  }

  /**
   * The console's file, written whole over the one before: when the machine has come up, when it has stopped or has
   * not answered (`now`), and otherwise at most once a minute while the console changes. It never grows beyond what
   * is kept, whatever a machine writes.
   */
  #keep(now = false): Promise<unknown> {
    const path = this.#o.console, k = this.#kept;
    if (!path || !k.changed || (!now && Date.now() - k.at < 60_000)) return k.last;
    (k.changed = false, k.at = Date.now());
    return k.last = k.last.then(async () => {
      await Deno.writeTextFile(`${path}.new`, this.console(), { mode: 0o600 });
      await Deno.rename(`${path}.new`, path);
    }).catch((e) => this.#say(`the workspace's machine: its console could not be kept in ${path}: ${String((e as Error)?.message ?? e).slice(0, 200)}`));
  }

  /** What is said of a machine that did not come up: that, the last lines of its console, and where the rest is. */
  async #trace(what: string): Promise<string> {
    await this.#keep(true);
    const lines = this.console().split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("--- the machine was started")).slice(-LAST.lines);
    const where = this.#o.console ? ` (the rest is in ${this.#o.console})` : "";
    return lines.length ? `${what}; its console's last lines${where}:\n${lines.map((l) => `  ${l.slice(0, LAST.width)}`).join("\n")}` : `${what}; its console said nothing${where}`;
  }

  /** One try at starting it; a try that fails before there is a monitor (whose end would be noticed) is followed by the next from here. */
  #try(): void {
    const before = this.#child;
    void this.#boot().catch((e) => {
      for (const line of String(e.message).split("\n")) this.#say(line);
      if (this.#child === before && !this.#stopped) {
        this.#pause = Math.min(this.#pause * 2, 60_000);
        setTimeout(() => this.#try(), this.#pause);
      }
    });
  }

  async #boot(): Promise<void> {
    const f = { ...this.#kit, scope: this.#o.tools.scope }, l = this.#limits, bwrap = this.#o.tools.bwrap ?? "/usr/bin/bwrap";
    for (const s of ["api.sock", "vsock.sock"]) await Deno.remove(`${this.dir}/run/${s}`).catch(() => {});
    const isRestore = !!this.#snapMeta;
    const disk = (name: string, ro: boolean, fmt: "raw" | "qcow2" = "raw", backing = false) =>
      `path=/vm/${name},image_type=${fmt}${ro ? ",readonly=on" : ""}${backing ? ",backing_files=on" : ""}`;

    const extraBinds: string[] = [];
    if (this.#baseDir && (this.#diskFmt === "qcow2" || isRestore)) {
      extraBinds.push("--ro-bind", this.#baseDir, "/base");
    }
    if (this.#snapMeta) {
      extraBinds.push("--ro-bind", this.#snapMeta.dir, "/snap");
      const seenSnaps = new Set<string>();
      for (const anc of [...(this.#snapMeta.ancestors ?? []), { id: this.#snapMeta.id, dir: this.#snapMeta.dir }]) {
        if (seenSnaps.has(anc.id)) continue;
        seenSnaps.add(anc.id);
        extraBinds.push("--ro-bind", anc.dir, `/snaps/${anc.id}`);
      }
    }
    if (!isRestore && this.#o.kernel) {
      extraBinds.push("--ro-bind", await Deno.realPath(this.#o.kernel), "/opt/io/vmlinux");
      if (this.#o.initramfs) extraBinds.push("--ro-bind", await Deno.realPath(this.#o.initramfs), "/opt/io/initramfs");
    } else if (!isRestore) {
      extraBinds.push("--ro-bind", f.firmware, "/opt/io/firmware");
    }

    const vmmArgs: string[] = isRestore
      ? [
        "--api-socket", "path=/vm/run/api.sock",
        "--restore", "source_url=file:///snap/ch-snap,memory_restore_mode=copyonwrite,external_fds=[net(_net0)@[3]],resume=true",
      ]
      : [
        "--api-socket", "path=/vm/run/api.sock",
        ...(this.#o.kernel
          ? [
            "--kernel", "/opt/io/vmlinux",
            ...(this.#o.initramfs ? ["--initramfs", "/opt/io/initramfs"] : []),
            "--cmdline", this.#o.cmdline ?? "console=ttyS0 root=/dev/vda1 rw",
          ]
          : ["--firmware", "/opt/io/firmware"]),
        "--disk",
        disk(this.#diskFile, false, this.#diskFmt, this.#diskFmt === "qcow2"),
        disk("opt.img", true),
        disk("shared.img", false),
        ...(this.#first ? [disk("seed.img", true)] : []),
        "--cpus", `boot=${l.cpus}`, "--memory", `size=${Math.floor(l.memory / MIB)}M`,
        "--serial", "tty", "--console", "off",
        "--net", `id=_net0,fd=3,mac=${MAC}`, "--vsock", "cid=3,socket=/vm/run/vsock.sock",
        "--balloon", "size=0,free_page_reporting=on,deflate_on_oom=on", "--rng", "src=/dev/urandom",
      ];

    const args = [
      "--unshare-all", "--share-net", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
      "--uid", "1000", "--gid", "1000", "--hostname", "io-vm", "--size", String(16 * MIB), "--tmpfs", "/",
      "--ro-bind", f.vmm, "/opt/io/vmm", "--ro-bind", f.scope, "/opt/io/io-scope",
      ...extraBinds,
      "--proc", "/proc", "--dev", "/dev", "--dev-bind", "/dev/kvm", "/dev/kvm",
      "--bind", await Deno.realPath(this.dir), "/vm", "--chdir", "/vm",
      "--", "/opt/io/io-scope", "/opt/io/vmm",
      ...vmmArgs,
    ];
    const [program, ...rest] = this.#net.inside([this.#net.tool, "tap", DEVICE, "--", bwrap, ...args]);
    const child = this.#child = hostCommand(program, { args: rest, stdin: "null", stdout: "piped", stderr: "piped" }).spawn();
    const began = Date.now();
    // What the monitor says (its error output) goes into the door's log, and what runs in the machine can make it speak
    // (root writing to a port of the machine's devices is a line each time): 60 lines a minute, the rest counted, as
    // for the machine's programs.
    (async () => {
      for await (const chunk of child.stderr.pipeThrough(new TextDecoderStream())) for (const line of chunk.split("\n").filter(Boolean)) this.#say(`the workspace's machine: ${line.slice(0, 300)}`);
    })().catch(() => {});
    // The machine's console (its serial port, which the monitor passes on its own output) is kept, the last of it,
    // and is never said in the door's log as it comes: what a machine writes there has no measure but this one.
    this.#raw = `${this.#raw}\n--- the machine was started (${new Date().toISOString()}) ---\n`;
    // (the monitor can end before its last words are read from the pipe: they are read to the end before the file is
    // written for the last time, or for 5 s at the most)
    const drained = this.#drained = (async () => {
      for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) (this.#raw = (this.#raw + chunk).slice(-2 * CONSOLE), this.#kept.changed = true);
    })().catch(() => {});
    const keeping = setInterval(() => void this.#keep(), 60_000);
    let ended = false;
    void child.status.then(() => {
      ended = true;
      clearInterval(keeping);
      void lastWords(drained).then(() => this.#keep(true)); // (its last words, read to the end)
      this.#gone.add(child);
      if (this.#child !== child) return;
      const was = this.#up;
      this.#up = false;
      if (!this.#stopped) this.#state("down", "the machine stopped");
      for (const fn of this.#down) fn();
      if (this.#stopped) return;
      this.#pause = was && Date.now() - began > 60_000 ? 1000 : Math.min(this.#pause * 2, 60_000);
      this.#said(`door: the workspace's machine stopped; starting it again in ${this.#pause / 1000} s`);
      setTimeout(() => this.#try(), this.#pause);
    });
    for (const until = Date.now() + (this.#o.boot ?? BOOT_MS);;) {
      if (ended) throw new Error(await this.#trace("the workspace's machine stopped before it was up"));
      // (not let to call the machine at all is no matter of waiting: it is said)
      const answered = await this.#ask({ op: "ping" }, 2000).then((a) => a.ok === true, (e) => {
        if (e instanceof Deno.errors.NotCapable || e instanceof Deno.errors.PermissionDenied) throw e;
        return false;
      });
      if (answered) break;
      if (Date.now() > until) {
        try {
          child.kill();
        } catch { /* ended */ }
        throw new Error(await this.#trace("the workspace's machine did not answer in time"));
      }
      await new Promise((r) => setTimeout(r, isRestore ? 20 : 100));
    }
    await this.clock();
    try {
      // (a machine restored from a snapshot wakes as it was when the snapshot was taken: its first start and this
      // start's setting up were done then)
      if (!isRestore) {
        if (this.#first) {
          // The rest of its first start, once: the seed made its users and started Io's agent (before the machine's
          // network, and whether or not there is one); what root does here is on its disk when this has ended.
          const first = await this.as("root").spawn(["/bin/sh", "-c", this.#portable ? PORTABLE_FIRST : FIRST]).output();
          if (!first.success) throw new Error(`the workspace's machine could not be set up at its first start: ${dec.decode(first.stderr).trim().slice(0, 300)}`);
          // (it was read: later starts have none. A lab's machine keeps it aside, for a snapshot whose monitor's
          // settings still name it: snapshot())
          if (this.#portable) await Deno.rename(`${this.dir}/seed.img`, `${this.dir}/seed.done`).catch(() => Deno.remove(`${this.dir}/seed.img`).catch(() => {}));
          else await Deno.remove(`${this.dir}/seed.img`).catch(() => {});
          this.#first = false;
        }
        const each = await this.as("root").spawn(["/bin/sh", "-c", this.#portable ? PORTABLE_EACH_START : EACH_START]).output();
        if (!each.success) throw new Error(`the workspace's machine could not be set up for this start: ${dec.decode(each.stderr).trim().slice(0, 300)}`);
        // (from here on Io's agent there starts users' programs: until it is told, it starts root's only)
      }
      const born = await this.#born();
      await this.#setUp();
      void this.#ways(child, born);
      for (const fn of this.#hooks) await fn();
    } catch (e) {
      // (a machine that is not as its programs need it is not left running as if it were: it is ended, and tried again)
      try {
        child.kill();
      } catch { /* ended */ }
      throw e;
    }
    if (ended) throw new Error("the workspace's machine stopped as it came up");
    await this.#keep(true); // (what it said as it came up)
    this.#up = true;
    this.#state("up");
    this.#waiting.splice(0).forEach((r) => r());
    void this.#balloon(child);
  }

  /**
   * The machine's balloon, for as long as this start of it runs (SPEC §12): every 2 s what the computer has to spare
   * and how long its programs waited on memory; while the balloon is in use or the computer is short, what the monitor
   * says of the balloon and of the machine's memory. What the rule (balloon.ts) asks is asked of the monitor, and said.
   */
  async #balloon(child: Deno.ChildProcess): Promise<void> {
    const api = `${this.dir}/run/api.sock`, memory = Math.floor(this.#limits.memory / MIB) * MIB;
    let b: Balloon = EMPTY, has = false, failed = 0;
    for (;;) {
      await new Promise((r) => Deno.unrefTimer(setTimeout(r, EVERY)));
      if (this.#gone.has(child) || this.#stopped) return;
      try {
        const at = Date.now(), had = Deno.systemMemoryInfo();
        const p = policy(had.total, memory, this.#o.spare);
        const r: Reading = { at, available: had.available, actual: b.asked, ...await pressure() };
        if (b.asked > 0 || b.actual > 0 || short(r, p) > 0) {
          if (!has) {
            // (asked once for this start: a monitor started without a balloon is left as it is)
            const info = await monitorApi(api, "GET", "vm.info");
            if (info.status !== 200) throw new Error(`it answered ${info.status} for what it runs`);
            if (!JSON.parse(info.body)?.config?.balloon) return this.#said("door: the workspace's machine has no balloon: it is left as it is, whatever the computer has to spare");
            has = true;
          }
          Object.assign(r, await this.#measure(api, at));
        }
        const d = decide(b, r, p);
        if (d.ask !== undefined) {
          const done = await monitorApi(api, "PUT", "vm.resize", { desired_balloon: d.ask });
          if (done.status !== 204) throw new Error(`it answered ${done.status}: ${done.body.slice(0, 200)}`);
        }
        b = d.next;
        if (d.say) this.#said(`door: ${d.say}`);
      } catch (e) {
        // (not let to read what the computer has, or to call the monitor: there is nothing to do, and it is said once)
        const never = e instanceof Deno.errors.NotCapable || e instanceof Deno.errors.PermissionDenied;
        if (never || Date.now() - failed > 60_000) {
          failed = Date.now();
          this.#said(`door: the workspace's machine's balloon could not be asked about: ${String((e as Error)?.message ?? e).slice(0, 200)}${never ? " (it is left as it is)" : ""}`);
        }
        if (never) return;
      }
    }
  }

  /**
   * The balloon as the machine has made it, and the machine's memory as its kernel said it after `at` (each request
   * for it has the kernel say it anew, for the next: the next is waited for, 100 ms at a time, twice at the most).
   * Of a machine that says nothing of its memory, the balloon alone.
   */
  async #measure(api: string, at: number): Promise<Pick<Reading, "actual" | "free" | "spare">> {
    for (let tries = 0; tries < 3; tries++) {
      const said = await monitorApi(api, "GET", "vm.balloon-stats");
      const s = said.status === 200 ? JSON.parse(said.body) : undefined;
      if (typeof s?.balloon_actual !== "number") break;
      const { free_memory: free, available_memory: spare } = s.stats ?? {};
      if (s.last_update >= at && typeof free === "number" && typeof spare === "number") return { actual: s.balloon_actual, free, spare };
      if (tries === 2) return { actual: s.balloon_actual };
      await new Promise((r) => setTimeout(r, 100));
    }
    const info = await monitorApi(api, "GET", "vm.info"), i = info.status === 200 ? JSON.parse(info.body) : undefined;
    if (typeof i?.memory_actual_size !== "number" || typeof i?.config?.memory?.size !== "number") throw new Error(`it said nothing of its balloon (${info.status})`);
    return { actual: i.config.memory.size - i.memory_actual_size };
  }

  /**
   * The box's sockets a user of the machine may call (the `host` tool's, the `shared` tools'): Io's agent there says
   * when a user has made a connection to one, and it is taken up from here, with a connection of the door's own to
   * the box's socket. Nothing in the machine dials the computer: the monitor is given no socket to dial. Listened to
   * for as long as this start of the machine runs: an agent there that was started again is listened to again.
   *
   * And this connection, which stays, is how the door knows that the machine it set up is the one it speaks to. A
   * machine can start itself again (root's to do there), and its monitor does that without ending: what comes up
   * has nothing of what the door does at each start (the secrets' port open to every user, every user seeing every
   * program). So whenever the agent is there again, the door asks which start of the machine this is (`born`: the
   * one it set up), and another one is ended: it is started anew like any machine that stopped. The agent there
   * starts no program of a user meanwhile: it is told that a start is set up by the door alone, here and when a
   * start has been set up.
   */
  async #ways(child: Deno.ChildProcess, born: string): Promise<void> {
    const ways = this.#o.ways ?? {};
    const carried = new Map<string, number>(); // (each way's own: one user's crowd takes no place of another's)
    for (let again = false; !this.#gone.has(child) && !this.#stopped; again = true) {
      let conn: Deno.Conn | undefined;
      try {
        if (again) {
          if (await this.#born() !== born) {
            this.#said("door: the workspace's machine started itself again: it is ended, and started anew");
            try {
              child.kill();
            } catch { /* ended */ }
            return;
          }
          // (the same start, whose agent was started again: it knows of no start that is set up, and is told)
          await this.#setUp();
        }
        conn = await this.#dial();
        await conn.write(enc.encode('{"op":"ways"}\n'));
        for await (const line of linesOf(conn, 4096)) {
          let m: Record<string, unknown>;
          try {
            m = JSON.parse(line);
          } catch {
            continue;
          }
          const path = typeof m.way === "string" && Object.hasOwn(ways, m.way) ? ways[m.way as keyof typeof WAYS] : undefined;
          const way = m.way as string, n = carried.get(way) ?? 0;
          if (!path || typeof m.id !== "string" || !/^[0-9a-f-]{36}$/.test(m.id) || n >= CARRIED) continue;
          carried.set(way, n + 1);
          void this.#carry(m.id, path).finally(() => carried.set(way, (carried.get(way) ?? 1) - 1));
        }
      } catch { /* the agent is not there now: asked again in a moment */ }
      try {
        conn?.close();
      } catch { /* closed */ }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  /** Io's agent in the machine is told that this start is set up: it starts no program of a user before. */
  async #setUp(): Promise<void> {
    const a = await this.#ask({ op: "up" });
    if (a.ok !== true) throw new Error("the workspace's machine was not told that its start is set up");
  }

  /** Which start of the machine this is: the kernel's own name for it, made anew each time the machine starts. */
  async #born(): Promise<string> {
    const said = await this.as("root").spawn(["/bin/cat", "/proc/sys/kernel/random/boot_id"]).output();
    const id = dec.decode(said.stdout).trim();
    if (!said.success || !/^[0-9a-f-]{36}$/.test(id)) throw new Error("the workspace's machine did not say which of its starts this is");
    return id;
  }

  /** One such connection, and one to the box's socket, as one: what either says goes to the other, and an end is passed on. */
  async #carry(id: string, path: string): Promise<void> {
    let here: Deno.Conn | undefined, there: Deno.Conn | undefined;
    try {
      here = await Deno.connect({ transport: "unix", path });
      there = await this.#dial();
      await there.write(enc.encode(JSON.stringify({ op: "attach", id }) + "\n"));
      await Promise.all([there.readable.pipeTo(here.writable).catch(() => {}), here.readable.pipeTo(there.writable).catch(() => {})]);
    } catch (e) {
      // (whoever called sees the connection end; the door's log says why, once a minute at most)
      if (Date.now() - this.#carryFailed > 60_000) {
        this.#carryFailed = Date.now();
        this.#said(`door: a call from the workspace's machine to ${path.slice(path.lastIndexOf("/") + 1)} could not be carried: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      }
    }
    for (const c of [here, there]) {
      try {
        c?.close();
      } catch { /* closed */ }
    }
  }

  /**
   * A connection to Io's agent in the machine (the monitor's channel: a Unix socket here, a port there). A machine
   * whose kernel is not up (yet, or ever: one that hangs before it) answers nothing on that channel, not even a no:
   * the wait for its word has an end (`ms`), or whoever asked would wait as long as the machine hangs.
   */
  async #dial(ms = 5000): Promise<Deno.Conn> {
    const conn = await Deno.connect({ transport: "unix", path: this.#sock });
    const late = setTimeout(() => {
      try {
        conn.close();
      } catch { /* closed */ }
    }, ms);
    try {
      await conn.write(enc.encode(`CONNECT ${GUEST_PORT}\n`));
      const buf = new Uint8Array(32);
      let got = "";
      while (!got.includes("\n")) {
        const n = await conn.read(buf);
        if (n === null) throw new Error("the machine's agent is not there");
        got += dec.decode(buf.subarray(0, n));
        if (got.length > 64) break;
      }
      if (!got.startsWith("OK ")) throw new Error("the machine's agent is not there");
      return conn;
    } catch (e) {
      try {
        conn.close();
      } catch { /* closed: it gave no word in time */ }
      throw e instanceof Deno.errors.BadResource || e instanceof Deno.errors.Interrupted ? new Error("the machine's agent is not there") : e;
    } finally {
      clearTimeout(late);
    }
  }

  /** One question to the agent, and its one answer. */
  async #ask(q: Record<string, unknown>, ms = 10_000): Promise<Record<string, unknown>> {
    let conn: Deno.Conn | undefined;
    const late = setTimeout(() => conn?.close(), ms);
    try {
      conn = await this.#dial(ms);
      await conn.write(enc.encode(JSON.stringify(q) + "\n"));
      for await (const line of linesOf(conn, 4096)) return JSON.parse(line);
      throw new Error("the machine's agent gave no answer");
    } finally {
      clearTimeout(late);
      try {
        conn?.close();
      } catch { /* closed */ }
    }
  }

  /** The machine's clock, set to the computer's (it has no other time to go by: the wall lets no time service through). */
  async clock(): Promise<void> {
    const a = await this.#ask({ op: "clock", ms: Date.now() });
    if (a.ok !== true) throw new Error("the machine's clock could not be set");
  }

  /** The machine's programs, started as one of its users: what the door starts there, it starts through this. */
  as(user: string): Sandbox {
    return { kind: this.kind, spawn: (argv, opts = {}) => this.#run(user, argv, opts) };
  }

  /** An agent's programs: Io's agent in the machine starts them only as a user whose number an agent has (SPEC §12). */
  agent(user: string): Sandbox {
    return { kind: this.kind, spawn: (argv, opts = {}) => this.#run(user, argv, opts, true) };
  }

  /** Every program of that user ends: Io's agent in the machine signals them as that user, until none is left. */
  async end(user: string): Promise<number> {
    const a = await this.#ask({ op: "end", user }, 15_000);
    if (typeof a.ended !== "number") throw new Error(typeof a.error === "string" ? a.error : "the machine's agent did not say what it ended");
    return a.ended;
  }

  #run(user: string, argv: string[], opts: { env?: Record<string, string>; cwd?: string }, agent = false): Started {
    let conn: Deno.Conn | undefined, gone = false, sent!: () => void;
    const out = output(agent), err = output(agent), stdout = out.stream, stderr = err.stream;
    // What the program is told (its input, its end, a signal) goes after the request that starts it, never before
    // and never instead: each line waits for the one before it, and the first for the request to be sent.
    let last: Promise<void> = new Promise<void>((r) => sent = r);
    const tell = (o: unknown) => {
      const bytes = enc.encode(JSON.stringify(o) + "\n");
      return last = last.then(async () => {
        for (let at = 0; conn && at < bytes.length;) at += await conn.write(bytes.subarray(at));
      }).catch(() => {});
    };
    const status = (async () => {
      let code: number | null = null, signal: string | null = null, said = false;
      try {
        conn = await this.#dial();
        if (gone) throw new Error("ended before it was started");
        const request = enc.encode(JSON.stringify({ op: "run", user, argv, env: opts.env ?? {}, ...(opts.cwd ? { cwd: opts.cwd } : {}), ...(agent ? { agent: true } : {}) }) + "\n");
        for (let at = 0; at < request.length;) at += await conn.write(request.subarray(at));
        sent();
        for await (const line of linesOf(conn, 128 << 10)) {
          const m = JSON.parse(line);
          if (typeof m.o === "string") await out.put(piece(m.o));
          else if (typeof m.e === "string") await err.put(piece(m.e));
          else if (typeof m.error === "string") await err.put(enc.encode(`${m.error.slice(0, 300)}\n`));
          else if ("exit" in m) (code = typeof m.exit === "number" ? m.exit : null, signal = typeof m.signal === "string" ? m.signal : null, said = true);
        }
      } catch (e) {
        await err.put(enc.encode(`${(e as Error).message.slice(0, 300)}\n`));
      }
      sent(); // (what was to be told goes nowhere now, and nothing waits for it)
      out.close();
      err.close();
      try {
        conn?.close();
      } catch { /* closed */ }
      // (a program whose end was not said went with the machine, or with its agent)
      return { success: said && code === 0, code: said && code !== null ? code : 1, signal: signal as Deno.Signal | null };
    })();
    return {
      status,
      stdout,
      stderr,
      write: (bytes: Uint8Array) => tell({ i: b64(bytes) }),
      end: () => tell({ eof: true }),
      kill: (sig: Deno.Signal = "SIGTERM") => {
        gone = true;
        // (nothing it says waits for a reader once it is asked to end)
        out.end();
        err.end();
        // (asked to end; and its connection's end is its end in any case)
        void tell({ kill: sig }).then(() => setTimeout(() => {
          try {
            conn?.close();
          } catch { /* closed */ }
        }, 6000));
      },
      output: async () => {
        const all = async (s: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(s).arrayBuffer());
        const [o, e, s] = await Promise.all([all(stdout), all(stderr), status]);
        return { ...s, stdout: o, stderr: e };
      },
    };
  }

  /** `fn` is told when the machine has gone away; it is started again after that. */
  whenDown(fn: () => void): void {
    this.#down.add(fn);
  }

  /** Whether the machine is up and its agent answers. */
  get up(): boolean {
    return this.#up;
  }

  /** Turns the machine off (asked first, so that what it was writing is written), ends its monitor, then its network. */
  async stop(opts?: { immediate?: boolean }): Promise<void> {
    this.#stopped = true;
    this.#state("stopped");
    for (const name of [...this.#served.keys()]) this.unreach(name);
    const child = this.#child;
    if (child) {
      if (opts?.immediate) {
        try {
          child.kill("SIGKILL");
        } catch { /* ended */ }
        await child.status.catch(() => {});
      } else {
        await this.#ask({ op: "off" }, 3000).catch(() => {});
        const late = setTimeout(() => {
          try {
            child.kill();
          } catch { /* ended */ }
        }, 15_000);
        await child.status.catch(() => {});
        clearTimeout(late);
      }
      await lastWords(this.#drained);
      await this.#keep(true);
    }
    this.#net.stop();
  }

  reach(name: string, to: number | keyof typeof SERVICES): Promise<string> {
    return typeof to === "number" ? this.#net.bridge(name, to) : this.#serve(name, to);
  }

  unreach(name: string): void {
    checkServiceName(name, this.#o.reach);
    const l = this.#served.get(name);
    if (!l) return this.#net.unbridge(name);
    this.#served.delete(name);
    try {
      l.close();
    } catch { /* closed */ }
    try {
      Deno.removeSync(`${this.#o.reach}/${name}.sock`);
    } catch { /* gone */ }
  }

  /**
   * A socket on the computer for one of Io's services in the machine (in the folder of the sockets that lead in): each
   * connection made to it is carried to that service by Io's agent there, over the machine's channel (`dial`), never
   * over its network. Made anew when asked again.
   */
  async #serve(name: string, service: keyof typeof SERVICES): Promise<string> {
    checkServiceName(name, this.#o.reach);
    if (!Object.hasOwn(SERVICES, service)) throw new Error("not a service's name");
    // (one made before for that name is closed; the network's helper is not asked, as it would take the new one away)
    if (this.#served.has(name)) this.unreach(name);
    const path = `${this.#o.reach}/${name}.sock`;
    await Deno.remove(path).catch(() => {});
    const l = Deno.listen({ transport: "unix", path });
    await Deno.chmod(path, 0o600);
    this.#served.set(name, l);
    let carried = 0;
    void (async () => {
      for await (const here of l) {
        if (carried >= DIALED) {
          here.close();
          continue;
        }
        carried++;
        void (async () => {
          let there: Deno.Conn | undefined;
          try {
            there = await this.#dial();
            await there.write(enc.encode(JSON.stringify({ op: "dial", service }) + "\n"));
            await Promise.all([there.readable.pipeTo(here.writable).catch(() => {}), here.readable.pipeTo(there.writable).catch(() => {})]);
          } catch { /* the machine, or its service, is not there: whoever called sees the connection end */ }
          for (const c of [here, there]) {
            try {
              c?.close();
            } catch { /* closed */ }
          }
        })().finally(() => carried--);
      }
    })().catch(() => {});
    return path;
  }

  /** A tar archive's files put into a folder, as that user's own: through a program of that user's (tar), fed here. */
  async put(user: string, into: string, tar: AsyncIterable<Uint8Array>): Promise<void> {
    const p = this.as(user).spawn(["/bin/sh", "-c", 'mkdir -p "$1" && exec tar -C "$1" -xf - --no-same-owner --no-overwrite-dir', "sh", into]);
    for await (const chunk of tar) await p.write!(chunk);
    await p.end!();
    const done = await p.output();
    if (!done.success) throw new Error(dec.decode(done.stderr).trim().slice(0, 300) || "the files could not be put there");
  }

  /** Extract a folder from inside the workspace as a tar archive (symmetric counterpart to `put`). */
  async get(user: string, from: string): Promise<Uint8Array> {
    const done = await this.as(user).spawn(["/bin/sh", "-c", 'exec tar -C "$1" -cf - .', "sh", from]).output();
    if (!done.success) throw new Error(dec.decode(done.stderr).trim().slice(0, 300) || `could not archive ${from}`);
    return done.stdout;
  }

  /** Call Cloud Hypervisor's HTTP REST API directly over `${this.dir}/run/api.sock` (zero ch-remote dependency). */
  async #chApi(method: string, path: string, body?: unknown): Promise<{ status: number; body: string }> {
    const conn = await Deno.connect({ transport: "unix", path: `${this.dir}/run/api.sock` });
    try {
      const payload = body !== undefined ? JSON.stringify(body) : "";
      const req = `${method} ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n${
        payload ? `Content-Type: application/json\r\nContent-Length: ${enc.encode(payload).length}\r\n` : ""
      }\r\n${payload}`;
      await conn.write(enc.encode(req));
      let raw = new Uint8Array(0);
      const buf = new Uint8Array(16384);
      let headerEnd = -1;
      let status = 0;
      let contentLength: number | null = null;
      for (;;) {
        const n = await conn.read(buf);
        if (n === null) break;
        const merged = new Uint8Array(raw.length + n);
        merged.set(raw, 0);
        merged.set(buf.subarray(0, n), raw.length);
        raw = merged;
        if (headerEnd < 0) {
          const headText = dec.decode(raw);
          const idx = headText.indexOf("\r\n\r\n");
          if (idx >= 0) {
            headerEnd = idx + 4;
            const headLines = headText.slice(0, idx).split("\r\n");
            status = Number(headLines[0].split(" ")[1] ?? 0);
            for (const line of headLines.slice(1)) {
              const m = /^content-length:\s*(\d+)/i.exec(line);
              if (m) contentLength = Number(m[1]);
            }
            if (status === 204 || status === 304 || contentLength === 0) break;
            if (contentLength !== null && raw.length - headerEnd >= contentLength) break;
          }
        } else if (contentLength !== null && raw.length - headerEnd >= contentLength) {
          break;
        }
      }
      const respBody = headerEnd >= 0 ? dec.decode(raw.subarray(headerEnd, contentLength !== null ? headerEnd + contentLength : undefined)) : "";
      return { status, body: respBody };
    } finally {
      try { conn.close(); } catch { /* closed */ }
    }
  }

  /**
   * Capture a live, consistent Cloud Hypervisor VM snapshot (RAM + device state + quiescent disk/shared/opt) into
   * `destDir`. Subsequent workspaces launched with `restore: destDir` wake in <200ms using `copyonwrite` RAM + CoW disk!
   */
  async snapshot(destDir: string): Promise<WorkspaceSnapshot> {
    if (!this.#up) throw new Error("cannot snapshot a workspace that is not up");
    await Deno.mkdir(destDir, { recursive: true, mode: 0o700 });
    const destReal = await Deno.realPath(destDir);
    const tmpSnap = `${this.dir}/snap-tmp`;
    await Deno.remove(tmpSnap, { recursive: true }).catch(() => {});
    await Deno.mkdir(tmpSnap, { recursive: true, mode: 0o700 });

    // 1. Flush guest page caches to disk before pausing
    await this.as("root").spawn(["/bin/sync"]).output();
    // 2. Pause VM cleanly
    const p = await this.#chApi("PUT", "/api/v1/vm.pause");
    if (p.status < 200 || p.status >= 300) throw new Error(`vm.pause failed (${p.status}): ${p.body}`);
    let hasSeed = false;
    try {
      // 3. Snapshot RAM + vCPU/virtio state inside /vm/snap-tmp
      const s = await this.#chApi("PUT", "/api/v1/vm.snapshot", { destination_url: "file:///vm/snap-tmp" });
      if (s.status < 200 || s.status >= 300) throw new Error(`vm.snapshot failed (${s.status}): ${s.body}`);
      // 4. Copy quiescent disks to destDir while paused
      for (const f of [this.#diskFile, "shared.img", "opt.img", "opt.list"]) {
        if (await exists(`${this.dir}/${f}`)) {
          await quiet(await tool("cp"), ["--sparse=always", "--reflink=auto", "--", `${this.dir}/${f}`, `${destReal}/${f}`]);
          await Deno.chmod(`${destReal}/${f}`, 0o600);
        }
      }
      // If snapshot was taken on a first-boot VM, ch-snap/config.json references /vm/seed.img; preserve it so restore opens it!
      const cfgText = await Deno.readTextFile(`${tmpSnap}/config.json`).catch(() => "");
      if (cfgText.includes("/vm/seed.img")) {
        const seedSrc = await exists(`${this.dir}/seed.img`) ? `${this.dir}/seed.img` : await exists(`${this.dir}/seed.done`) ? `${this.dir}/seed.done` : "";
        if (seedSrc) {
          await Deno.copyFile(seedSrc, `${destReal}/seed.img`);
          await Deno.chmod(`${destReal}/seed.img`, 0o600);
          hasSeed = true;
        }
      }
      await Deno.remove(`${destReal}/ch-snap`, { recursive: true }).catch(() => {});
      await Deno.rename(tmpSnap, `${destReal}/ch-snap`);
    } finally {
      await this.#chApi("PUT", "/api/v1/vm.resume").catch(() => {});
      await Deno.remove(tmpSnap, { recursive: true }).catch(() => {});
    }

    const id = `s_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const ancestors = this.#snapMeta
      ? [...(this.#snapMeta.ancestors ?? []), { id: this.#snapMeta.id, dir: this.#snapMeta.dir }]
      : [];
    const meta: WorkspaceSnapshot = {
      id,
      dir: destReal,
      diskFile: this.#diskFile,
      baseDir: this.#baseDir,
      baseFile: this.#baseFile,
      ancestors,
      hasSeed,
      memory: this.#limits.memory,
      cpus: this.#limits.cpus,
      created: new Date().toISOString(),
    };
    await Deno.writeTextFile(`${destReal}/meta.json`, JSON.stringify(meta, null, 2), { mode: 0o600 });
    return meta;
  }

  /**
   * Whether this computer can hold such a workspace: the hypervisor's device, and this user's leave to open it; a
   * network with a machine's device, handed to a program in a container; and (with `kit`) a machine started in a
   * scratch folder that runs a program as its user. What is missing is said in a sentence a person can act on.
   */
  static async check(o: { tools: { net: string; scope: string }; kit?: string; scratch: string; wait?: number }): Promise<string[]> {
    const found: string[] = [];
    // Deno gates /dev/* device nodes behind `--allow-all` (lost once startup hardening revokes `--allow-ffi`),
    // so fall back to a direct O_RDWR shell probe when Deno throws NotCapable.
    const noKvm = "this computer cannot run a workspace: it has no /dev/kvm (a PC switches that on in its firmware's setup, as Intel VT-x or AMD-V; a rented server's provider has to pass it on, as nested virtualization)";
    const deniedKvm = `you may not start a workspace's machine on this computer yet (/dev/kvm is not yours to open). This lets you, once: sudo usermod -aG kvm ${Deno.env.get("USER") ?? "<you>"}   (then log out and in again)`;
    try {
      await Deno.stat("/dev/kvm");
      (await Deno.open("/dev/kvm", { read: true, write: true })).close();
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) throw new Error(noKvm);
      if (e instanceof Deno.errors.PermissionDenied) throw new Error(deniedKvm);
      if (e instanceof Deno.errors.NotCapable) {
        const probe = await hostCommand("/bin/sh", {
          args: ["-c", "if [ ! -e /dev/kvm ]; then exit 2; fi; exec 3<>/dev/kvm"],
          stdin: "null", stdout: "null", stderr: "null",
        }).output();
        if (probe.code === 2) throw new Error(noKvm);
        if (!probe.success) throw new Error(deniedKvm);
      } else {
        throw e;
      }
    }
    found.push("this computer can run a workspace's machine, and you may start one");
    const net = new Net(`${o.scratch}/n`, o.tools, { reach: `${o.scratch}/r`, guest: { address: INSIDE.self, setup: GUEST_SETUP, rules: guestRules } });
    try {
      await net.start();
      // (the container a machine's monitor runs in, and the device it is handed: tried with a program that only looks)
      const sb = new Bwrap(`${o.scratch}/s`, [], o.tools.scope, net);
      await sb.prepare();
      const tried = await sb.spawn(["/bin/true"]).output();
      if (!tried.success) throw new Error(`nothing could be started in a sandbox: ${dec.decode(tried.stderr).trim().slice(0, 300)}`);
      const [program, ...rest] = net.inside([o.tools.net, "tap", DEVICE, "--", "/bin/true"]);
      const device = await hostCommand(program, { args: rest, stdin: "null", stdout: "null", stderr: "piped" }).output();
      if (!device.success) throw new Error(`the network's device for a machine could not be opened: ${dec.decode(device.stderr).trim().slice(0, 300)}`);
      found.push("the wall can be built on this computer: a machine's monitor in a container, in a network of its own");
    } finally {
      net.stop();
    }
    if (o.kit) {
      // Check the kit against the package's pins before the trial boot, fetching only missing files.
      const source = Deno.env.get("IO_VM_FROM");
      const fetched = await hostCommand("/bin/sh", {
        env: source ? { IO_VM_FROM: source } : {},
        args: [new URL("../../../tools/vm-fetch.sh", import.meta.url).pathname, o.kit],
        stdin: "null", stdout: "piped", stderr: "piped",
      }).output();
      if (!fetched.success) throw new Error(`what a workspace's machine is made of could not be fetched (about 330 MB): ${dec.decode(fetched.stderr).trim().slice(-300)}`);
      if (!await Deno.stat("/usr/sbin/mke2fs").then(() => true, () => Deno.stat("/sbin/mke2fs").then(() => true, () => false))) {
        throw new Error("this computer has no mke2fs (the e2fsprogs package), which makes a workspace's disks");
      }
      const opt = { deno: Deno.execPath(), "guest.ts": new URL("../../inside/guest.ts", import.meta.url).pathname };
      // (what the monitor says is kept for a machine that does not answer: so many lines of it)
      const monitor: string[] = [], wait = o.wait ?? BOOT_MS;
      const vm = new CloudHypervisor({ dir: `${o.scratch}/v`, network: `${o.scratch}/vn`, reach: `${o.scratch}/vr`, tools: o.tools, kit: o.kit, opt, limits: { disk: 8 * 2 ** 30 }, boot: wait, said: (line) => void (monitor.length < 200 && monitor.push(line)) });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // The machine's disks are made first, and that is not counted in the time it is given to answer (a copy of
        // its image, which a busy disk makes slow): it is said by itself when it took long.
        const before = Date.now();
        await vm.prepare();
        if (Date.now() - before > 10_000) found.push(`the machine's disks were made in ${Math.round((Date.now() - before) / 1000)} s`);
        // (the timer is cleared however the start ends: one left running keeps the check's process alive for its time)
        const late = Symbol("late"), began = Date.now(), within = wait === BOOT_MS ? "five minutes" : `${Math.round(wait / 1000)} seconds`;
        const how = await Promise.race([vm.start(), new Promise<typeof late>((r) => timer = setTimeout(() => r(late), wait))]);
        if (how === late) {
          throw Object.assign(new Error(await vm.#trace(`a machine was started and did not answer within ${within}`)), { console: vm.console(), monitor, found });
        }
        const took = Math.round((Date.now() - began) / 1000);
        const who = await vm.as("cora").spawn(["/usr/bin/id", "-un"]).output();
        if (dec.decode(who.stdout).trim() !== "cora") throw new Error("a machine started, and a program could not be run in it as its user");
        found.push(`a workspace's machine starts on this computer, and runs a program as its user (it answered after ${took} s; it is given ${within})`);
      } finally {
        clearTimeout(timer);
        await vm.stop();
      }
    }
    return found;
  }

}
