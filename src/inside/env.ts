// The names of a program's environment that Io keeps for itself (SPEC §6.8, §13). One list, in one place: what no
// secret for a command's environment may be called (the box's `ask_secret`, the door's keeping and giving of one,
// src/box/agents.ts and src/exec/secrets.ts) and what `io-agent run --env` forwards to no agent (src/inside/agent.ts).
// It imports nothing, so that the workspace is given it beside Io's runner, as a file of its own.

/** A name of an environment, as a shell writes one: a letter or `_`, then letters, digits and `_`, 128 at most. */
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/**
 * A set that also holds every name beginning with one of Io's prefixes, and git's numbered settings (`has` answers
 * for every name).
 */
class Refused extends Set<string> {
  override has(name: string): boolean {
    return super.has(name) || /^(LD_|DYLD_|GLIBC_|IO_)/.test(name) || /^GIT_CONFIG_(KEY|VALUE)_[0-9]+$/.test(name);
  }
}

/**
 * The names Io keeps for itself: those the workspace sets for every program it starts (`HOME`, `USER`, `LOGNAME`,
 * `SHELL`, `LANG`, `PATH`, and `NO_COLOR`); those the dynamic loader, interpreter, shell, git, TLS, or proxy acts on
 * as a program starts (every name beginning `LD_`, `DYLD_`, or `GLIBC_`, shell hooks, runtime startup options, CA/TLS
 * overrides, and proxy variables); and every name of Io's own (`IO_`), the model's two among them. A command's
 * environment is put together inside the workspace (§12), so none of these reaches a program on the computer; they are
 * refused all the same, so that a value the person typed never steers how a program starts, and nothing of Io's is handed on.
 *
 * Of what steers a program's start it holds what `sudo` takes out of an environment for that reason (its own list of
 * such names: the shell's, the resolver's and the locale's, and each interpreter's library path, options and
 * debugger), and the same of what git, node, java and TLS read: where their settings and libraries are looked for,
 * the programs they are told to run (an editor, a pager, an asker for a password, a way to connect), and what makes
 * them trust a certificate or none. A name that only says who someone is (a token, a user, a password) is none of
 * these, whatever it begins with: `NODE_AUTH_TOKEN` and `GIT_TOKEN` are given as any other.
 */
export const ENV_OWN: ReadonlySet<string> = new Refused([
  "HOME", "USER", "LOGNAME", "SHELL", "LANG", "PATH", "NO_COLOR",
  "BASH_ENV", "ENV", "IFS", "PS4", "SHELLOPTS", "BASHOPTS", "PROMPT_COMMAND", "CDPATH", "GLOBIGNORE",
  "ZDOTDIR", "FPATH", "NULLCMD", "READNULLCMD", "TMPPREFIX",
  "LOCALDOMAIN", "RES_OPTIONS", "HOSTALIASES", "NLSPATH", "PATH_LOCALE", "LOCPATH", "GCONV_PATH",
  "TERMINFO", "TERMINFO_DIRS", "TERMPATH", "TERMCAP",
  "EDITOR", "VISUAL", "PAGER", "MANPAGER", "SSH_ASKPASS", "SUDO_ASKPASS",
  "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "NODE_PATH", "NODE_REPL_EXTERNAL_MODULE", "NODE_TLS_REJECT_UNAUTHORIZED",
  "PYTHONSTARTUP", "PYTHONPATH", "PYTHONHOME", "PYTHONUSERBASE", "PYTHONINSPECT", "PYTHONBREAKPOINT", "PYTHONWARNINGS", "PYTHONHTTPSVERIFY",
  "DENO_DIR", "DENO_CERT",
  "PERL5OPT", "PERL5LIB", "PERLLIB", "PERL5DB", "PERLIO_DEBUG",
  "RUBYOPT", "RUBYLIB",
  "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS",
  "GIT_SSH_COMMAND", "GIT_EXEC_PATH", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
  "GIT_CONFIG", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_SSH", "GIT_ASKPASS", "GIT_EXTERNAL_DIFF",
  "GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_PAGER", "GIT_PROXY_COMMAND", "GIT_TEMPLATE_DIR",
  "GIT_SSL_NO_VERIFY", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
]);

/** Whether two secret tokens match, in a time that does not depend on where they differ. */
export function sameToken(a: string | null | undefined, b: string): boolean {
  const s = a ?? "";
  let d = s.length ^ b.length;
  for (let i = 0; i < b.length; i++) d |= (s.charCodeAt(i) | 0) ^ b.charCodeAt(i);
  return d === 0;
}
