// What a new workspace's machine is told at its first start, and the small disk it is told on. The machine is a
// stock Debian image: nothing of Io's is in it. Its first boot reads a volume labelled CIDATA (cloud-init's "NoCloud"),
// which says who its users are, where Io's own programs are found (a read-only disk the door makes: /opt/io), and
// that Io's agent is to run from then on: that is all, and it is done before the machine's network is set up, and
// whether or not it ever is (the agent is the door's only way in, and speaks over a channel of its own). The rest of
// a first start is the door's to do through that agent (FIRST). After that first boot cloud-init is off for good.
// The volume is made here, byte for byte, by no program of the computer's (few computers have one for it).

/** The users of a workspace's machine, by their numbers there. */
export const USERS = { cora: 1000, desk: 1001, visits: 1002, guests: 1003 } as const;
/** The group of every user that is an agent: who has the shared folder. */
export const AGENTS = "agents";
/** The numbers of the agents the person's own agent sets up beside itself (src/inside/agent.ts makes them). */
export const FIRST_AGENT = 2000, LAST_AGENT = 2999;
/** Pre-provisioned reusable Tier 2 subsubagent worker pool UIDs (`sub01..sub32`). */
export const FIRST_SUBAGENT = 3000, LAST_SUBAGENT = 3031;
/** Made in the machine when its first start is done, after what that start did is on its disk. */
export const FIRST_DONE = "/var/lib/io/first-start-done";
/** Where Io's agent in the machine listens (vsock; a port below 1024 is root's to take there). */
export const GUEST_PORT = 700;
/** The box's sockets a user of the machine may call: where each is in the machine, and whose it is there. */
export const WAYS = {
  host: { path: "/run/io/host.sock", user: "cora" },
  shared: { path: "/run/io-visits/shared.sock", user: "visits" },
  delegate: { path: "/run/io-delegate/delegate.sock", user: "root", group: AGENTS },
} as const;
/**
 * Io's services that listen in the machine itself, on a socket of their own, and not at its address: where each is.
 * The door reaches one through Io's agent there (`dial`), which is told these at its start; the door names no path.
 */
export const SERVICES = { desktop: { path: "/run/io-desk/desktop.sock", user: "desk" } } as const;

/**
 * What root does in the machine so that every program of a user is one Io's agent started, and ends with what it
 * ends: at the first start, and at each start for a machine set up before. Nobody logs in: sshd's units, the Unix
 * socket and the vsock port systemd makes for it by itself and its template are masked, and sshd is told to let no
 * user in. And no user but root and the person's own agent has a manager of its own: systemd lets any user ask for
 * one that stays ("linger"), so its unit starts only for a user whose number is a file's name in a folder of root's.
 */
export const NO_LOGINS = `systemctl mask --now ssh.service ssh.socket sshd-unix-local.socket sshd-vsock.socket sshd@.service > /dev/null 2>&1 || true
install -d -m 0755 /etc/ssh/sshd_config.d /etc/systemd/system/user@.service.d /etc/io/user-managers
printf 'DenyUsers *\\n' > /etc/ssh/sshd_config.d/00-io.conf
: > /etc/io/user-managers/0
: > /etc/io/user-managers/${USERS.cora}
printf '[Unit]\\nConditionPathExists=/etc/io/user-managers/%%i\\n' > /etc/systemd/system/user@.service.d/io.conf
systemctl daemon-reload
for u in $(systemctl list-units --no-legend --plain --state=active 'user@*.service' | cut -d' ' -f1); do
  case $u in user@0.service|user@${USERS.cora}.service) ;; *) systemctl stop "$u" > /dev/null 2>&1 || true ;; esac
done`;

/** NO_LOGINS for a lab's image of another distribution (systemd or OpenRC; a step its image has no tool for is passed over). */
export const PORTABLE_NO_LOGINS = `if command -v systemctl >/dev/null 2>&1; then
  systemctl mask --now ssh.service ssh.socket sshd.service sshd.socket sshd-unix-local.socket sshd-vsock.socket sshd@.service > /dev/null 2>&1 || true
  mkdir -p /etc/systemd/system/user@.service.d /etc/io/user-managers
  chmod 0755 /etc/systemd/system/user@.service.d /etc/io/user-managers
  : > /etc/io/user-managers/0
  : > /etc/io/user-managers/${USERS.cora}
  printf '[Unit]\\nConditionPathExists=/etc/io/user-managers/%%i\\n' > /etc/systemd/system/user@.service.d/io.conf
  systemctl daemon-reload 2>/dev/null || true
  for u in $(systemctl list-units --no-legend --plain --state=active 'user@*.service' 2>/dev/null | cut -d' ' -f1); do
    case $u in user@0.service|user@${USERS.cora}.service) ;; *) systemctl stop "$u" > /dev/null 2>&1 || true ;; esac
  done
elif command -v rc-service >/dev/null 2>&1; then
  rc-service sshd stop >/dev/null 2>&1 || true
  rc-update del sshd default >/dev/null 2>&1 || true
fi
mkdir -p /etc/ssh/sshd_config.d && chmod 0755 /etc/ssh/sshd_config.d
printf 'DenyUsers *\\n' > /etc/ssh/sshd_config.d/00-io.conf`;

const SECTOR = 512, RESERVED = 1, FATS = 2, ROOT_ENTRIES = 224, ROOT_SECTORS = ROOT_ENTRIES * 32 / SECTOR;

/**
 * A FAT12 volume as bytes: `files` in its root folder under their own names (long names, as every system since 1995
 * reads them), nothing else. `sectors`: its whole size, in sectors of 512 bytes (at most 4,096: more would not be
 * FAT12). The same input gives the same bytes.
 */
export function fat(label: string, files: Record<string, Uint8Array>, sectors = 4096): Uint8Array {
  if (!/^[A-Z0-9]{1,11}$/.test(label)) throw new Error("a volume's label is 1 to 11 capital letters and digits");
  if (!Number.isInteger(sectors) || sectors < 64 || sectors > 4096) throw new Error("a seed volume has 64 to 4096 sectors");
  // the table's size: 12 bits for every cluster, and for the two entries before the first
  let fatSectors = 1;
  const clustersWith = (f: number) => sectors - RESERVED - FATS * f - ROOT_SECTORS;
  while (Math.floor(fatSectors * SECTOR * 2 / 3) < clustersWith(fatSectors) + 2) fatSectors++;
  const clusters = clustersWith(fatSectors), first = RESERVED + FATS * fatSectors + ROOT_SECTORS;
  const img = new Uint8Array(sectors * SECTOR), view = new DataView(img.buffer), ascii = (s: string) => new TextEncoder().encode(s);
  const name11 = label.padEnd(11, " ");
  img.set([0xeb, 0x3c, 0x90]);
  img.set(ascii("IO      "), 3);
  view.setUint16(11, SECTOR, true);
  img[13] = 1; // sectors in a cluster
  view.setUint16(14, RESERVED, true);
  img[16] = FATS;
  view.setUint16(17, ROOT_ENTRIES, true);
  view.setUint16(19, sectors, true);
  img[21] = 0xf8;
  view.setUint16(22, fatSectors, true);
  view.setUint16(24, 32, true);
  view.setUint16(26, 2, true);
  img[36] = 0x80;
  img[38] = 0x29;
  view.setUint32(39, 0x10c0da7a, true);
  img.set(ascii(name11), 43);
  img.set(ascii("FAT12   "), 54);
  img[510] = 0x55, img[511] = 0xaa;
  const table = new Uint8Array(fatSectors * SECTOR);
  const link = (n: number, v: number) => {
    const o = n + (n >> 1);
    if (n & 1) (table[o] = (table[o] & 0x0f) | ((v & 0x0f) << 4), table[o + 1] = v >> 4);
    else (table[o] = v & 0xff, table[o + 1] = (table[o + 1] & 0xf0) | ((v >> 8) & 0x0f));
  };
  link(0, 0xff8), link(1, 0xfff);
  const root = new Uint8Array(ROOT_SECTORS * SECTOR), rv = new DataView(root.buffer);
  root.set(ascii(name11)), root[11] = 0x08; // the volume's label, as an entry of its own
  let entry = 1, next = 2, n = 0;
  for (const [name, bytes] of Object.entries(files)) {
    if (!name || name.length > 255 || [...name].some((c) => c.charCodeAt(0) < 32 || '"*/:<>?\\|'.includes(c))) throw new Error(`"${name}" is no name for a file on this volume`);
    const units = [...name].flatMap((c) => c.length === 1 ? [c.charCodeAt(0)] : [c.charCodeAt(0), c.charCodeAt(1)]);
    const short = ascii(`IOFILE~${String(++n).padStart(1, "0")}`.padEnd(8, " ").slice(0, 8) + "   ");
    if (n > 9) throw new Error("a seed volume holds at most nine files");
    let sum = 0;
    for (const b of short) sum = (((sum & 1) << 7) + (sum >> 1) + b) & 0xff;
    const parts = Math.ceil(units.length / 13), need = Math.ceil(bytes.length / SECTOR);
    if (entry + parts + 1 > ROOT_ENTRIES || next + need > clusters + 2) throw new Error("the seed volume is full");
    // the long name, in pieces of 13, last piece first; ended by a zero and filled with ones
    const padded = units.length % 13 ? [...units, 0, ...Array(13).fill(0xffff)].slice(0, parts * 13) : units;
    for (let p = parts; p >= 1; p--) {
      const at = entry++ * 32, piece = padded.slice((p - 1) * 13, p * 13);
      root[at] = p | (p === parts ? 0x40 : 0), root[at + 11] = 0x0f, root[at + 13] = sum;
      piece.forEach((u, i) => rv.setUint16(at + (i < 5 ? 1 + 2 * i : i < 11 ? 14 + 2 * (i - 5) : 28 + 2 * (i - 11)), u, true));
    }
    const at = entry++ * 32;
    root.set(short, at), root[at + 11] = 0x20;
    rv.setUint16(at + 26, need ? next : 0, true), rv.setUint32(at + 28, bytes.length, true);
    img.set(bytes, (first + next - 2) * SECTOR);
    for (let i = 0; i < need; i++) link(next + i, i === need - 1 ? 0xfff : next + i + 1);
    next += need;
  }
  for (let f = 0; f < FATS; f++) img.set(table, (RESERVED + f * fatSectors) * SECTOR);
  img.set(root, (RESERVED + FATS * fatSectors) * SECTOR);
  return img;
}

/** One line of a unit or script, kept out of YAML's way: the text as a block, indented under its key. */
const block = (text: string, by: number) => text.replace(/\n+$/, "").split("\n").map((l) => " ".repeat(by) + l).join("\n");

/**
 * Io's agent in the machine, as its service: root's, the kernel's last choice when memory runs out (what it starts is
 * set back to an ordinary score), and kept when a program it started is killed for memory. It is started as early as
 * the machine can run it, and waits for nothing it does not need: its own disk, the machine's file systems, the
 * kernel's settings, the machine's own folders and its rules of confinement (so that what the door then sets up is
 * not set anew behind it), and, at a first start, the users (cloud-init makes them before the network is set up).
 * Not for the network, and not for what a stock image puts behind it: with a unit's usual dependencies it would start
 * after `sysinit.target`, which at a first start waits for cloud-init's second stage, which waits for the network to
 * be "online" (two minutes, when it is not). How it is started is not said here: that is a file on the disk of Io's
 * own programs (`guest.sh`, vm.ts), which the door makes at each start, so that a later Io starts its agent its own
 * way in a machine an earlier one set up.
 */
const AGENT_UNIT = `[Unit]
Description=Io's agent in the workspace
DefaultDependencies=no
RequiresMountsFor=/opt/io
After=local-fs.target systemd-sysctl.service systemd-tmpfiles-setup.service apparmor.service cloud-init-local.service
Conflicts=shutdown.target
Before=shutdown.target

[Service]
ExecStart=/bin/sh /opt/io/guest.sh
Environment=DENO_DIR=/var/cache/io-deno DENO_NO_UPDATE_CHECK=1 NO_COLOR=1 HOME=/root
Restart=always
RestartSec=1
OOMPolicy=continue
OOMScoreAdjust=-1000
TasksMax=16384

[Install]
WantedBy=multi-user.target
`;

/**
 * What root does in the machine so that Io's agent is its service, as this Io says it: at the first start (the seed),
 * and at each start (a machine set up before is given the unit here, and its next start is the first under it).
 */
export const AGENT = `cat > /etc/systemd/system/io-guest.service << 'IO_UNIT'
${AGENT_UNIT}IO_UNIT
rm -rf /etc/systemd/system/io-guest.service.d
systemctl daemon-reload`;

/** AGENT for a lab's image: systemd's unit, or OpenRC's service where there is no systemd. */
export const PORTABLE_AGENT = `if command -v systemctl >/dev/null 2>&1 && [ -d /etc/systemd/system ]; then
cat > /etc/systemd/system/io-guest.service << 'IO_UNIT'
${AGENT_UNIT}IO_UNIT
rm -rf /etc/systemd/system/io-guest.service.d
systemctl daemon-reload 2>/dev/null || true
elif [ -d /etc/init.d ]; then
cat > /etc/init.d/io-guest << 'IO_RC'
#!/sbin/openrc-run
name="io-guest"
command="/bin/sh"
command_args="/opt/io/guest.sh"
command_background=true
pidfile="/run/io-guest.pid"
depend() { need localmount; }
IO_RC
chmod 0755 /etc/init.d/io-guest
fi`;

/**
 * The machine's own network service leaves alone the rules for its routes that it did not make: it would take away
 * Io's (who may call the gateway's port for secrets, cloud-hypervisor.ts) each time it sets the card up.
 */
export const RULES_KEPT = { path: "/etc/systemd/networkd.conf.d/io.conf", text: "[Network]\\nManageForeignRoutingPolicyRules=no\\n" } as const;

/**
 * What the machine does at its first start, before its network is set up (cloud-init's first stage, which this seed
 * has do all of its work: `dsmode: local`): where its two disks of Io's are mounted, and Io's agent, started as soon
 * as the machine can run it.
 */
const EARLY = `# Io: the way in. Run by cloud-init at the machine's first start, before its network is set up.
set -eu
install -d -m 0755 /opt/io /shared /etc/systemd/networkd.conf.d
grep -q IOOPT /etc/fstab || printf '%s\\n' \\
  'LABEL=IOOPT /opt/io ext4 ro,nodev,nosuid,nofail 0 0' \\
  'LABEL=IOSHARED /shared ext4 rw,nodev,nosuid,nosymfollow,nofail 0 0' >> /etc/fstab
printf '${RULES_KEPT.text}' > ${RULES_KEPT.path}
${AGENT}
systemctl enable --quiet io-guest.service
systemctl start --no-block io-guest.service
`;

/**
 * EARLY for a lab's image of another distribution (Debian, Fedora, Alpine, ...): what the image ships at the numbers of
 * Io's users is let go, its disks are mounted here (with the options of the lines above), SELinux is permissive, and
 * Io's agent is started by systemd, OpenRC or itself.
 */
const PORTABLE_EARLY = `# Io: the way in. Run by cloud-init at the machine's first start, before its network is set up.
set -eu
# Free UIDs 1000..1003 if distro shipped a default user there (e.g. Ubuntu's 'ubuntu' at uid 1000)
for u in $(awk -F: '$3>=1000 && $3<=1003 && $1!="cora" && $1!="desk" && $1!="visits" && $1!="guests" {print $1}' /etc/passwd 2>/dev/null); do
  userdel -f "$u" 2>/dev/null || deluser "$u" 2>/dev/null || true
done
mkdir -p /opt/io /shared /etc/systemd/networkd.conf.d /var/log
chmod 0755 /opt/io /shared /etc/systemd/networkd.conf.d
grep -q IOOPT /etc/fstab || printf '%s\\n' \\
  'LABEL=IOOPT /opt/io ext4 ro,nodev,nosuid,nofail 0 0' \\
  'LABEL=IOSHARED /shared ext4 rw,nodev,nosuid,nosymfollow,nofail 0 0' >> /etc/fstab
mount_lbl() {
  mountpoint -q "$2" 2>/dev/null && return 0
  mount -o "$3" "LABEL=$1" "$2" 2>/dev/null && return 0
  [ -e "/dev/disk/by-label/$1" ] && mount -o "$3" "/dev/disk/by-label/$1" "$2" 2>/dev/null && return 0
  dev=$(blkid -L "$1" 2>/dev/null || findfs "LABEL=$1" 2>/dev/null || true)
  [ -n "$dev" ] && mount -o "$3" "$dev" "$2" 2>/dev/null && return 0
  return 0
}
mount_lbl IOOPT /opt/io ro,nodev,nosuid
mount_lbl IOSHARED /shared rw,nodev,nosuid,nosymfollow
if [ -f /sys/fs/selinux/enforce ]; then
  setenforce 0 2>/dev/null || true
  [ -f /etc/selinux/config ] && sed -i 's/^SELINUX=enforcing/SELINUX=permissive/' /etc/selinux/config 2>/dev/null || true
fi
if command -v systemctl >/dev/null 2>&1; then
  systemctl mask NetworkManager-wait-online.service systemd-networkd-wait-online.service >/dev/null 2>&1 || true
fi
printf '${RULES_KEPT.text}' > ${RULES_KEPT.path}
${PORTABLE_AGENT}
if command -v systemctl >/dev/null 2>&1 && [ -d /etc/systemd/system ]; then
  systemctl enable --quiet io-guest.service 2>/dev/null || true
  systemctl start --no-block io-guest.service 2>/dev/null || true
elif command -v rc-update >/dev/null 2>&1; then
  rc-update add io-guest default >/dev/null 2>&1 || true
  rc-service io-guest start >/dev/null 2>&1 || (nohup /bin/sh /opt/io/guest.sh >/var/log/io-guest.log 2>&1 </dev/null &)
else
  nohup /bin/sh /opt/io/guest.sh >/var/log/io-guest.log 2>&1 </dev/null &
fi
`;

/**
 * The rest of a machine's first start: what the door has root do there once, through Io's agent, when its users are
 * made (by then they are: the agent starts after cloud-init's first stage).
 */
export const FIRST = `set -eu
# homes are their owners' alone; the projects are the person's own agent's
chmod 0700 /home/* /root
install -d -o cora -g cora -m 0700 /work
# the shared folder: a disk of its own, where no link is ever followed, for every user that is an agent
mountpoint -q /shared || mount /shared
chown root:${AGENTS} /shared
chmod 2770 /shared
# (what one agent leaves there is every agent's to read and write, whatever umask it was made under: the folder's
# default rights, which what is made in it takes on. Written as the kernel keeps them; the image has no tool for it.)
python3 -c 'import os,struct
acl=struct.pack("<I",2)+b"".join(struct.pack("<HHI",t,p,0xffffffff) for t,p in ((1,7),(4,7),(32,0)))
os.setxattr("/shared","system.posix_acl_default",acl)'
# the machine's clock is set by the computer it runs on (the wall lets no time service through)
systemctl disable --now systemd-timesyncd.service 2> /dev/null || true
# this was the first start: there is no second one of this. What it did is put on the disk before it says so (a
# machine stopped before that is set up anew by the door)
sync
install -d -m 0700 /var/lib/io
touch ${FIRST_DONE}
sync
`;

/** FIRST for a lab's image: Io's users and group made where cloud-init did not, and each step passed over that the image has no tool for. */
export const PORTABLE_FIRST = `set -eu
# Ensure group '${AGENTS}' and Io users exist even on distros where io-guest started before cloud-init users-groups
if ! grep -q '^${AGENTS}:' /etc/group 2>/dev/null; then
  groupadd -r ${AGENTS} 2>/dev/null || addgroup -S ${AGENTS} 2>/dev/null || addgroup ${AGENTS} 2>/dev/null || true
fi
DEF_SH="/bin/sh"
[ -x /bin/bash ] && DEF_SH="/bin/bash"
ensure_user() {
  uname="$1"; uuid="$2"
  if id "$uname" >/dev/null 2>&1; then return 0; fi
  # Wait briefly in case cloud-init users-groups is still finishing
  for _ in 1 2 3 4 5; do id "$uname" >/dev/null 2>&1 && return 0; sleep 0.3; done
  if command -v useradd >/dev/null 2>&1; then
    useradd -m -u "$uuid" -G ${AGENTS} -s "$DEF_SH" "$uname" 2>/dev/null || true
  elif command -v adduser >/dev/null 2>&1; then
    adduser -D -u "$uuid" -s "$DEF_SH" "$uname" 2>/dev/null || true
    addgroup "$uname" ${AGENTS} 2>/dev/null || true
  fi
}
ensure_user cora ${USERS.cora}
ensure_user desk ${USERS.desk}
ensure_user visits ${USERS.visits}
ensure_user guests ${USERS.guests}
if [ -d /etc/sudoers.d ] && [ ! -f /etc/sudoers.d/90-io-cora ]; then
  printf 'cora ALL=(ALL) NOPASSWD:ALL\\n' > /etc/sudoers.d/90-io-cora
  chmod 0440 /etc/sudoers.d/90-io-cora
fi
# homes are their owners' alone; the projects are the person's own agent's
chmod 0700 /home/* /root 2>/dev/null || true
mkdir -p /work && chown cora:cora /work && chmod 0700 /work
# the shared folder: a disk of its own, where no link is ever followed, for every user that is an agent
if ! mountpoint -q /shared 2>/dev/null; then
  mount /shared 2>/dev/null || mount -o rw,nodev,nosuid,nosymfollow LABEL=IOSHARED /shared 2>/dev/null || {
    dev=$(blkid -L IOSHARED 2>/dev/null || findfs LABEL=IOSHARED 2>/dev/null || true)
    [ -n "$dev" ] && mount -o rw,nodev,nosuid,nosymfollow "$dev" /shared 2>/dev/null || true
  }
fi
chown root:${AGENTS} /shared
chmod 2770 /shared
# default POSIX ACL so files left in /shared are rw by all agents (works with setfacl, python3, or graceful fallback)
if command -v setfacl >/dev/null 2>&1; then
  setfacl -d -m u::rwx,g::rwx,o::0 /shared 2>/dev/null || true
elif command -v python3 >/dev/null 2>&1; then
  python3 -c 'import os,struct
acl=struct.pack("<I",2)+b"".join(struct.pack("<HHI",t,p,0xffffffff) for t,p in ((1,7),(4,7),(32,0)))
os.setxattr("/shared","system.posix_acl_default",acl)' 2>/dev/null || true
fi
# the machine's clock is set by the computer it runs on (the wall lets no time service through)
if command -v systemctl >/dev/null 2>&1; then
  systemctl disable --now systemd-timesyncd.service chronyd.service 2> /dev/null || true
fi
# this was the first start: there is no second one of this. What it did is put on the disk before it says so (a
# machine stopped before that is set up anew by the door)
sync
mkdir -p /var/lib/io && chmod 0700 /var/lib/io
touch ${FIRST_DONE}
sync
`;

/**
 * The seed volume of a workspace's machine: who it is and what it does at its first start. Nothing in it is secret
 * (a token never goes this way: programs are given theirs when they are started, over the agent's connection).
 */
export function seed(id: string, network?: string, opts: { portable?: boolean; shell?: string; hostname?: string } = {}): Uint8Array {
  // (a lab's image may name its shell and its machine, and is set up by the PORTABLE_ scripts: the person's is as here)
  const sh = opts.shell ?? "/bin/bash", host = opts.hostname ?? "workspace";
  // (both are written into the machine's first-start instructions as they are: a name is a host's label and a shell
  // a plain path, or this is no seed. Whoever may name them names no line of those instructions.)
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(host)) throw new Error("a workspace machine's name is one label of letters, digits and hyphens");
  if (!/^(?:\/[A-Za-z0-9._-]{1,32}){1,6}$/.test(sh)) throw new Error("a workspace machine's shell is a plain path");
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) throw new Error("a workspace machine's instance id is a plain word");
  const user = (name: keyof typeof USERS, more: string) =>
    `  - name: ${name}\n    uid: ${USERS[name]}\n    groups: [${AGENTS}]\n    lock_passwd: true\n    shell: ${sh}\n${more}`;
  const userData = `#cloud-config
hostname: ${host}
manage_etc_hosts: localhost
ssh_pwauth: false
package_update: false
package_upgrade: false
groups:
  - ${AGENTS}
users:
${user("cora", "    sudo: ALL=(ALL) NOPASSWD:ALL\n")}${user("desk", "")}${user("visits", "")}${user("guests", "")}bootcmd:
  - |
${block(opts.portable ? PORTABLE_EARLY : EARLY, 4)}
runcmd:
  - [touch, /etc/cloud/cloud-init.disabled]
`;
  // (`dsmode: local`: cloud-init does all that this seed says in its first stage, before the network is set up, and
  // not in its second, which waits for the network. Its last stage turns it off: not sooner, for a stage that is
  // skipped is one the others wait for.)
  const metaData = `instance-id: ${id}\nlocal-hostname: ${host}\ndsmode: local\n`;
  const enc = new TextEncoder();
  // (how its network is set up is its backend's to say: a machine with no network card has none)
  return fat("CIDATA", { "user-data": enc.encode(userData), "meta-data": enc.encode(metaData), ...(network ? { "network-config": enc.encode(network) } : {}) });
}
