// The names of a program's environment that Io keeps for itself (SPEC §6.8, §13). One list, in one place: what no
// secret for a command's environment may be called (the box's `ask_secret`, the door's keeping and giving of one,
// src/box/agents.ts and src/exec/secrets.ts) and what `io-agent run --env` forwards to no agent (src/inside/agent.ts).
// It imports nothing, so that the workspace is given it beside Io's runner, as a file of its own.

/** A name of an environment, as a shell writes one: a letter or `_`, then letters, digits and `_`, 128 at most. */
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** A set that also holds every name beginning with one of Io's prefixes (`has` answers for every name). */
class Refused extends Set<string> {
  override has(name: string): boolean {
    return super.has(name) || /^(LD_|GLIBC_|IO_)/.test(name);
  }
}

/**
 * The names Io keeps for itself: those the workspace sets for every program it starts (`HOME`, `USER`, `LOGNAME`,
 * `SHELL`, `LANG`, `PATH`, and `NO_COLOR`); those the dynamic loader or a shell acts on as a program starts (every
 * name beginning `LD_` or `GLIBC_`, `BASH_ENV`, `ENV`, `IFS`, `PS4`, `SHELLOPTS`, `BASHOPTS`, `PROMPT_COMMAND`,
 * `CDPATH`, `GLOBIGNORE`); and every name of Io's own (`IO_`), the model's two among them. A command's environment is
 * put together inside the workspace (§12), so none of these reaches a program on the computer; they are refused all
 * the same, so that a value the person typed never steers how a program starts, and nothing of Io's is handed on.
 */
export const ENV_OWN: ReadonlySet<string> = new Refused([
  "HOME", "USER", "LOGNAME", "SHELL", "LANG", "PATH", "NO_COLOR",
  "BASH_ENV", "ENV", "IFS", "PS4", "SHELLOPTS", "BASHOPTS", "PROMPT_COMMAND", "CDPATH", "GLOBIGNORE",
]);

/** Whether two secret tokens match, in a time that does not depend on where they differ. */
export function sameToken(a: string | null | undefined, b: string): boolean {
  const s = a ?? "";
  let d = s.length ^ b.length;
  for (let i = 0; i < b.length; i++) d |= (s.charCodeAt(i) | 0) ^ b.charCodeAt(i);
  return d === 0;
}
