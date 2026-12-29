// Zero-root cross-platform process hardening against same-UID host peers (other local AI agents,
// debuggers, core dumps, and /proc/<pid>/{mem,environ,maps} inspection). Never requires root and
// degrades cleanly when FFI is unavailable or the host OS lacks a given primitive.
//
// Security boundary note (H1):
// - On Linux, `prctl(PR_SET_DUMPABLE, 0)` protects processes in the initial user namespace (notably
//   Door, which holds `root.key`, the Vault DEK, and master journal key `K_j`) from same-UID
//   non-root host peers reading `/proc/<pid>/{mem,environ,maps}` or attaching with `ptrace`.
// - Inside a child user namespace (`bwrap --unshare-user`, used for the network-facing daemon and
//   gateway), the Linux kernel grants a same-UID process in the parent user namespace `CAP_SYS_PTRACE`
//   over the child user namespace, so `PR_SET_DUMPABLE=0` alone does NOT block parent-userns peers
//   from inspecting the daemon's RAM. That is why `root.key`, the Vault DEK, and master `K_j` NEVER
//   leave Door: the daemon only receives a derived per-file key for the current chat.log salt.

export interface HardenResult {
  ok: boolean;
  mechanism: string;
  reason?: string;
}

const LINUX_LIBC = ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1"] as const;
const PR_SET_DUMPABLE = 4;
const PT_DENY_ATTACH = 31;
const SEM_FAILCRITICALERRORS = 0x0001;
const SEM_NOGPFAULTERRORBOX = 0x0002;

function hasFfiPermission(): boolean {
  try {
    return Deno.permissions.querySync({ name: "ffi" }).state === "granted";
  } catch {
    return false;
  }
}

/**
 * Applies the strongest available zero-root OS protection against same-UID process inspection and
 * core dumps:
 * - Linux: `prctl(PR_SET_DUMPABLE, 0)` (blocks `/proc/<pid>/{mem,environ,maps,root}` and `ptrace`
 *   from same-UID non-root processes even when `yama.ptrace_scope = 0`, and disables core dumps).
 * - macOS: `ptrace(PT_DENY_ATTACH, 0, 0, 0)` (blocks debugger / memory attachment by peers).
 * - Windows: `SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX)` (disables WER crash
 *   dump boxes with zero admin privileges).
 * Never throws; returns a structured result describing what was applied.
 */
export function hardenProcess(opts: { revokeFfi?: boolean } = {}): HardenResult {
  const revoke = () => {
    if (opts.revokeFfi === false) return;
    try {
      Deno.permissions.revokeSync({ name: "ffi" });
    } catch { /* ignore if already absent or unsupported */ }
  };
  if (!hasFfiPermission()) {
    return { ok: false, mechanism: "unavailable", reason: "ffi permission not granted" };
  }
  try {
    const os = Deno.build.os;
    if (os === "linux") {
      let lastError = "no libc found";
      for (const lib of LINUX_LIBC) {
        try {
          const libc = Deno.dlopen(lib, {
            prctl: { parameters: ["i32", "u64", "u64", "u64", "u64"], result: "i32" },
          });
          try {
            if (libc.symbols.prctl(PR_SET_DUMPABLE, 0n, 0n, 0n, 0n) !== 0) {
              return { ok: false, mechanism: "prctl", reason: "prctl(PR_SET_DUMPABLE, 0) returned non-zero" };
            }
            return { ok: true, mechanism: "prctl(PR_SET_DUMPABLE=0)" };
          } finally {
            libc.close();
          }
        } catch (e) {
          lastError = (e as Error)?.message ?? String(e);
        }
      }
      return { ok: false, mechanism: "prctl", reason: lastError };
    }
    if (os === "darwin") {
      try {
        const libc = Deno.dlopen("libSystem.B.dylib", {
          ptrace: { parameters: ["i32", "i32", "usize", "i32"], result: "i32" },
        });
        try {
          if (libc.symbols.ptrace(PT_DENY_ATTACH, 0, 0n, 0) !== 0) {
            return { ok: false, mechanism: "ptrace", reason: "ptrace(PT_DENY_ATTACH) returned non-zero" };
          }
          return { ok: true, mechanism: "ptrace(PT_DENY_ATTACH)" };
        } finally {
          libc.close();
        }
      } catch (e) {
        return { ok: false, mechanism: "ptrace", reason: (e as Error)?.message ?? String(e) };
      }
    }
    if (os === "windows") {
      try {
        const kernel32 = Deno.dlopen("kernel32.dll", {
          SetErrorMode: { parameters: ["u32"], result: "u32" },
        });
        try {
          kernel32.symbols.SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
          return { ok: true, mechanism: "SetErrorMode(NO_WER_DUMP)" };
        } finally {
          kernel32.close();
        }
      } catch (e) {
        return { ok: false, mechanism: "SetErrorMode", reason: (e as Error)?.message ?? String(e) };
      }
    }
    return { ok: false, mechanism: "unsupported", reason: `no process dump guard on ${os}` };
  } finally {
    // Permanently drop --allow-ffi after the single startup hardening syscall so Deno's narrow
    // permission walls cannot be bypassed via libc dlopen on bare metal or non-Linux hosts.
    revoke();
  }
}

/** Overwrites every provided byte buffer with zeros in place. */
export function zeroBytes(...buffers: (Uint8Array | undefined | null)[]): void {
  for (const buf of buffers) {
    if (buf instanceof Uint8Array) buf.fill(0);
  }
}

/**
 * Reads a secret environment variable once (only if permission is already granted, never prompting)
 * and deletes it from the process environment immediately so it does not linger in JS env lookups.
 */
export function takeEnvSecret(name: string): string | undefined {
  try {
    if (Deno.permissions.querySync({ name: "env", variable: name }).state !== "granted") return undefined;
    const val = Deno.env.get(name);
    if (val !== undefined) Deno.env.delete(name);
    return val || undefined;
  } catch {
    return undefined;
  }
}

const HEX_TOKEN = /^[0-9a-f]{64}$/;

/**
 * Reads one per-boot 256-bit hex authentication token line from `stdin` (capped at 128 bytes),
 * zeroing the raw input buffer before returning. Leaves `stdin` open so callers can watch for
 * parent-process EOF to cascade clean shutdown without ever placing secrets in env or argv.
 */
export async function readTokenFromStdin(
  reader: { read(p: Uint8Array): Promise<number | null> } = Deno.stdin,
): Promise<string> {
  const buf = new Uint8Array(128);
  const one = new Uint8Array(1);
  let len = 0;
  try {
    while (len < buf.length) {
      const n = await reader.read(one);
      if (n === null) break;
      if (one[0] === 10) break;
      buf[len++] = one[0];
    }
    const token = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, len)).trim();
    if (!HEX_TOKEN.test(token)) {
      throw new Error("invalid or missing per-boot door token on stdin");
    }
    return token;
  } finally {
    buf.fill(0);
    one.fill(0);
  }
}
