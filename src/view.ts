// What a device shows on a terminal. Everything here is someone else's text (an agent's, a guest's, the box's), so it
// is made safe in one place: control characters are shown, never obeyed, and every line of speech names its speaker.
import { CONTROL, UNSEEN } from "./core/bytes.ts";
import type { Client } from "./core/client.ts";
import type { Entry } from "./core/log.ts";

// Two characters that are no characters (Unicode sets them aside for a program's own use) mark where a script begins
// and ends in a line that is on its way to the screen. Between them every character that cannot be seen is shown by
// its number; elsewhere only those that steer a terminal are. The marks themselves are never printed, and one that
// comes in someone else's text only makes what follows it stricter.
const OPEN = "\ufdd0", CLOSE = "\ufdd1";

/**
 * Text from others, made safe for a terminal: control characters are shown, never obeyed (and inside a script, every
 * character that cannot be seen), each as \u{its number}. Everything the terminal client prints goes through `print`,
 * which applies this to the whole line: one escaper, no field forgotten; applied twice it changes nothing more.
 * (Text that itself reads "\u{202e}" looks like a character that was made visible: a false alarm at worst, never a
 * character that goes unseen.)
 */
export function visible(text: string): string {
  let out = "", strict = false;
  for (const ch of text) {
    if (ch === OPEN || ch === CLOSE) strict = ch === OPEN;
    else out += CONTROL.test(ch) || (strict && UNSEEN.test(ch)) ? `\\u{${ch.codePointAt(0)!.toString(16)}}` : ch;
  }
  return out;
}

/** A field that belongs on one line (a name, a folder, a file's name): line breaks and tabs are shown, not obeyed. */
export function inline(text: string): string {
  return visible(text).replaceAll("\n", "\\n").replaceAll("\t", "\\t");
}

/** Text that is quoted, not said (a command's output, a file): every line marked, so none passes for Io's own. */
export function quoted(text: string): string {
  return text.replace(/\n$/, "").split("\n").map((l) => `    > ${l}`).join("\n");
}

/** A script, or the folder it runs in, on its way to the screen: what a person reads to say yes (see OPEN). */
const script = (text: string) => `${OPEN}${text.replaceAll(OPEN, "").replaceAll(CLOSE, "")}${CLOSE}`;

/** One entry as terminal lines (pass the result through `visible` before printing). */
export function show(e: Entry, c: Pick<Client, "me" | "roster" | "chat"> & { entries?: { chat: Entry[] } }): string | undefined {
  // (each of the door's lines names the request it is about, by the number its card was shown with)
  const b = e.body, short = (id: string) => visible(id.slice(0, 8)), about = (request: string) => ` #${c.chat.requests.get(request)?.seq ?? "?"}`,
    who = e.by.kind === "you"
      ? (e.by.device === c.me.id ? "you" : `your ${inline(c.roster.devices.get(e.by.device)?.name ?? "device")}`)
      : e.by.kind === "computer"
      ? "this computer"
      : e.by.kind === "agent"
      ? `agent ${e.by.name}` // an agent's name is whatever the harness says: never let it pass for "you"
      : e.by.kind === "guest"
      ? `guest ${e.by.agent}@${short(e.by.box)}`
      : "box";
  // every line of speech carries its speaker: a message cannot draw something that looks like Io's own lines
  if (b.type === "say") return b.text.split("\n").map((l) => `${who}: ${l}`).join("\n");
  if (b.type === "activity" || b.type === "step") return b.text.split("\n").map((l) => `  ${who} · ${l}`).join("\n");
  if (b.type === "ended") {
    // how a step ended, or that a message was cut off: said when it is not the plain end, with the step it is about
    // (looked for among the last entries: the box says an end soon after its step, or at its next start)
    if (b.how === "done") return undefined;
    // By §5.3's rules: an end counts only from the agent whose step or message it names, only the first of a step's,
    // and of a message only `stopped` or `failed`. (Anything else means nothing, and is not shown.)
    const recent = c.entries?.chat.slice(-512) ?? [], at = recent.findLastIndex((x) => x.hash === b.of), of = recent[at];
    const same = at >= 0 && of.by.kind === "agent" && e.by.kind === "agent" && of.by.name === e.by.name;
    const first = same && !recent.slice(at + 1).some((x) => x !== e && x.seq < e.seq && x.body.type === "ended" && x.body.of === b.of && (x.body.how !== "lost" || of.body.type === "step") && JSON.stringify(x.by) === JSON.stringify(e.by));
    if (!first) return undefined;
    if (of.body.type === "say") return b.how === "lost" ? undefined : `  ${who}: the message above was cut off (${b.how === "stopped" ? "it was stopped" : "it did not finish"})`;
    if (of.body.type !== "step") return undefined;
    const how = b.how === "lost" ? "was not followed to its end" : b.how;
    return `  ${who} · ${how}${b.note ? ` (${inline(b.note)})` : ""}: ${inline(of.body.text.slice(0, 200))}`;
  }
  if (b.type === "failed") return `  ${who} · ${inline(b.text)}${b.quote ? ` (it said: "${inline(b.quote)}")` : ""}`;
  // (a request is named by its number, as its card was shown)
  if (b.type === "stop") return `  ${who} stopped ${c.chat.requests.has(b.target) ? `request${about(b.target)}` : visible(b.target)}`;
  if (b.type === "request") {
    // everything the signature covers is on screen: the command line by line, where it runs, how long it may take
    const lines = b.command.split("\n").map((l) => `    | ${script(l)}`).join("\n");
    return `${who} asks to run on the host, ${b.sudo ? "AS ROOT (sudo)" : "as you"}:\n${lines}\n    in ${b.cwd ? script(b.cwd.replaceAll("\n", "\\n")) : "your home folder"}, ` +
      `stopped after ${b.timeout ?? 600} s\n  /run ${e.seq} or /refuse ${e.seq}`;
  }
  // What the agent asks the person. A question is answered here in the person's own words (a message closes it);
  // picking by number and typing a secret are the app's: this terminal's lines are the conversation, and a secret is
  // never put there.
  if (b.type === "question") {
    return b.questions.map((q) => `${who} asks: ${inline(q.text)}\n${q.options.map((o, i) => `    ${i + 1}. ${inline(o.label)}${o.note ? ` (${inline(o.note)})` : ""}`).join("\n")}`).join("\n") +
      "\n  answer in your own words, or pick in the app";
  }
  if (b.type === "answer") return `  ${who} picked ${b.picked.map((p) => p.map((i) => i + 1).join(" and ")).join("; ")}`;
  if (b.type === "secret") {
    const where = b.host ? `sent only to ${visible(b.host)}${visible(b.prefix ?? "")}` : "given to commands in the workspace";
    return `${who} asks for a secret, ${visible(b.name)} (${where}): ${inline(b.purpose)}\n  give it in the app, where it is sealed for this computer; never type it here`;
  }
  if (b.type === "kept") return `  this computer keeps the secret ${visible(c.chat.asks.get(b.secret)?.secret?.name ?? "that was asked for")}`;
  if (b.type === "decide") {
    const g = b.grant ? `, and lets ${b.grant.level === "sudo" ? "every script, sudo included," : "scripts as you"} run without asking until ${new Date(b.grant.until).toLocaleTimeString()}` : "";
    return `  ${who} ${b.run ? "approved" : "refused"} a request${g}`;
  }
  if (b.type === "revoke") return `  ${who} ended a window early`;
  if (b.type === "rules") return `  this computer moved its records to rules ${b.v}`;
  // (the three below are the door's own signed words: what ran, when by its clock, and what it would not run)
  if (b.type === "start") return `  host: running${about(b.request)}${b.grant ? " (your window allows it)" : ""}`;
  if (b.type === "declined") return `  host: not run${about(b.request)}${b.over ? "" : " (it can still be decided)"}: ${inline(b.why)}`;
  if (b.type === "result") {
    const notes = [
      b.bytes !== undefined && `it printed ${b.bytes} bytes: the first 64 KiB are kept`,
      b.left && "something it started is still running",
      b.lost && "its output was not kept",
      b.note !== undefined && inline(b.note),
    ].filter(Boolean).join("; ");
    return `  host:${about(b.request)} ${b.outcome}${b.exit !== undefined ? ` (exit ${b.exit})` : ""}${notes ? ` (${notes})` : ""}${b.output ? `\n${quoted(b.output)}` : ""}`;
  }
  if (b.type === "device.add") return `  ${who} added the device "${inline(b.name)}"`;
  if (b.type === "device.remove") return `  ${who} removed a device${b.keep?.length ? `, keeping ${b.keep.length} it had let in` : ""}`;
  if (b.type === "guest.add") return `  ${who} invited guest ${visible(b.agent)} of box ${short(b.box)} (it has the conversation and the shared folder, nothing else)`;
  if (b.type === "guest.remove") return `  ${who} uninvited guest ${visible(b.agent)} of box ${short(b.box)}`;
  if (b.type === "visit.add") return `  ${who} let agent ${visible(b.agent)} into the chat of box ${short(b.box)}`;
  if (b.type === "visit.remove") return `  ${who} ended agent ${visible(b.agent)}'s visit to box ${short(b.box)}`;
}
