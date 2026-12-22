// Only the owner console calls this. The installed command passes a bounded copy of
// the sealed here-document in IO_CONNECT_INPUT.
//
// Two safe approval modes:
//   1. Interactive terminal (/dev/tty): shows workspace, browser and 6-digit check number,
//      refuses pre-buffered stdin, and requires an explicit live 'y' keystroke.
//   2. Non-interactive (Cora via existing host escalation, or non-TTY host agents):
//      - Without --approve: read-only inspect (prints workspace, browser, check number; never enrolls).
//      - With --approve <6-digits>: verifies the 6 digits cryptographically match the sealed request
//        (preventing ciphertext substitution) before submitting ownerEnrollment to the Door.
import { BROWSER_REQUEST_MOST } from "./core/connect.ts";
import { utf8 } from "./core/bytes.ts";
import { inline } from "./view.ts";

export function isInteractiveTty(): boolean {
  return Deno.stdin.isTerminal() && Deno.stdout.isTerminal() && Deno.stderr.isTerminal();
}

export function browserInputOptional(): string | undefined {
  const encoded = Deno.env.get("IO_CONNECT_INPUT");
  Deno.env.delete("IO_CONNECT_INPUT");
  if (encoded === undefined || encoded === "") return undefined;
  try {
    if (encoded.length > 46_000) throw new Error();
    const pasted = atob(encoded);
    if (pasted.length === 0) return undefined;
    if (pasted.length > BROWSER_REQUEST_MOST + 256) throw new Error();
    const lines = pasted.replace(/\r?\n$/, "").split(/\r?\n/);
    if (lines.some((s) => !/^[A-Za-z0-9._-]{1,512}$/.test(s))) throw new Error();
    const request = lines.join("");
    if (!request.startsWith("io-connect1.") || request.length > BROWSER_REQUEST_MOST) throw new Error();
    return request;
  } catch {
    throw new Error("Copy the complete command from the new browser and run it here.");
  }
}

export function browserInput(): string {
  const request = browserInputOptional();
  if (!request) throw new Error("Copy the complete command from the new browser and run it here.");
  return request;
}

/** Extract sealed `io-connect1.` tokens from text, joining wrapped heredoc lines while stopping at delimiters. */
export function extractBrowserRequests(text: string): string[] {
  const out: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /io-connect1\.[A-Za-z0-9_-]+/.exec(lines[i]);
    if (!m) continue;
    let combined = m[0];
    if (m.index + m[0].length === lines[i].trimEnd().length) {
      while (i + 1 < lines.length && combined.length <= BROWSER_REQUEST_MOST) {
        const next = lines[i + 1].trim();
        if (!next || next === "IO_REQUEST" || !/^[A-Za-z0-9_-]{1,512}$/.test(next)) break;
        combined += next;
        i++;
      }
    }
    if (combined.length <= BROWSER_REQUEST_MOST) out.push(combined);
  }
  return out;
}

/** Sanitized read-only review summary for non-interactive callers (never grants access). */
export function formatInspect(workspace: string, label: string, code: string): string {
  const compact = code.replace(/\s+/g, "");
  return [
    `Workspace:     ${inline(workspace)}`,
    `Browser:       ${inline(label)}`,
    `Check number:  ${inline(code)}`,
    "",
    "No access granted yet. Confirm the check number matches your new browser, then re-run with:",
    `  --approve ${compact}`,
  ].join("\n");
}

/** Read one explicit decision. The whole decision must be typed after the review appears.
 * Never consume an answer from the request, a switch, a redirected file, or queued input. */
export async function confirmBrowser(workspace: string, label: string, code: string): Promise<boolean> {
  if (!isInteractiveTty()) {
    throw new Error("Use an interactive terminal on the computer running Io.");
  }
  const write = (s: string) => Deno.stdout.writeSync(utf8.encode(s));
  const buffer = new Uint8Array(32);
  Deno.stdin.setRaw(true);
  try {
    let reading = Deno.stdin.read(buffer);
    // Raw mode makes even a partial line available immediately. Reject prefilled
    // answers before printing a prompt that the person could respond to.
    const ready = await Promise.race([
      reading.then(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 100)),
    ]);
    if (!ready) throw new Error("Input arrived before review. Run the command again.");
    write(`\r\nConnect ${inline(JSON.stringify(label))} to ${inline(workspace)}?\r\n` +
      `It can read conversations and files, and approve actions.\r\n\r\n` +
      `Check number   ${inline(code)}\r\n\r\n` +
      `If the number matches the new browser, allow access? [y/N] `);
    let answer = "";
    for (;;) {
      const n = await reading;
      if (!n) return false;
      for (let i = 0; i < n; i++) {
        const ch = buffer[i];
        if (ch === 3 || ch === 4 || ch === 27) return false;
        if (ch === 13 || ch === 10) return i === n - 1 && answer === "y";
        if (ch === 8 || ch === 127) {
          if (answer) write("\b \b");
          answer = "";
        } else {
          if (answer || ![78, 89, 110, 121].includes(ch)) return false;
          answer = String.fromCharCode(ch).toLowerCase();
          write(answer);
        }
      }
      reading = Deno.stdin.read(buffer);
    }
  } finally {
    Deno.stdin.setRaw(false);
    write("\n");
  }
}
