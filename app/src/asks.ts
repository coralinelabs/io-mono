// What the person's own agent asks them, as cards in the conversation: a question with things to pick, and a secret
// to type. Neither signs anything. An answer is conversation; a secret is sealed by the client for the computer's
// door (src/core/seal.ts) and goes past the conversation: what is typed here is in the field until Save is pressed,
// and in no record, no message and no other place of the page.
//
// The words on these cards are the agent's (the question, its options, what a secret is for), each in a place of its
// own. What Io says of a secret (its name, where it goes, who can read it there) is worked out here from the
// request's fields, which the door holds the secret to; never from the agent's sentence.
import type { Ask, ModelAsked, Wanted } from "../../src/core/log.ts";
import { ICON } from "./icons.ts";
import { S } from "./page.ts";
import { esc, md, modelLocation } from "./text.ts";

export interface AskCtx {
  live: boolean; // connected: a press can go somewhere
  sending?: boolean;
  error?: string;
  picks?: number[][]; // what is picked on this device and not sent yet
}

/** Who asked: the lead by its name, any other agent of the workspace by its own (which is the workspace's to choose). */
const who = (a: Ask) => a.by === "lead" ? esc(S.name) : `The agent <code class="val">${esc(a.by.split("/").pop())}</code>`;
/** On which of the person's devices something was done. */
const on = (device: string) => device === S.me ? "here" : `on ${esc(S.devices.get(device)?.name ?? "another device")}`;

/**
 * Where a secret goes, and who can read it there: the same words on its card and in the settings. One that is bound
 * is added to a request outside the workspace, for that address only; any other is handed to commands inside it.
 */
export function scope(s: Pick<Wanted, "host" | "prefix" | "auth" | "user" | "header">): string {
  if (!s.host) return "When an agent requests this secret for a command, that command can read its value.";
  const where = `<code class="val">${esc(s.host)}${s.prefix && s.prefix !== "/" ? esc(s.prefix) : ""}</code>`;
  const as = s.auth === "basic" ? `as the password for <code class="val">${esc(s.user ?? "")}</code>`
    : s.auth === "header" ? `in the header <code class="val">${esc(s.header ?? "")}</code>` : "as a bearer token";
  return `Sent only to ${where} ${as}. Io adds it after the request leaves the agent’s programs. They can use it at that address but can’t read it unless the service sends it back.`;
}

/** Where a secret goes, said short on its card ("Sent only to api.github.com"); the rest of `scope` is in its Details. */
export function where(s: Pick<Wanted, "host" | "prefix">): string {
  return s.host ? `Sent only to <code class="val">${esc(s.host)}${s.prefix && s.prefix !== "/" ? esc(s.prefix) : ""}</code>` : "Commands can read this secret";
}

/** What is said of a card behind one press: a few facts, or a sentence, never in front. */
const details = (inner: string) => `<details class="why ask-d"><summary>Details</summary>${inner}</details>`;

const line = (ok: boolean, text: string) => `<div class="ask-r${ok ? "" : " no"}"><span class="tick">${ok ? "✓" : "–"}</span>${text}</div>`;

/** What became of it, by the entry that says so. */
function ended(a: Ask): string {
  const e = a.end!;
  if (e.how === "answered") return line(true, `Answered ${on(e.device)}`);
  if (e.how === "kept") return line(true, `Saved on the computer running Io. Entered ${on(e.device)}.`);
  if (e.how === "set") return line(true, `Model selected ${on(e.device)}`);
  if (a.model) return line(false, e.how === "said" ? "Model unchanged. You replied in chat." : e.how === "stopped" ? "Model unchanged." : "Model unchanged. A new request replaced this one.");
  if (e.how === "said") return line(false, a.secret ? "Secret not saved. You replied in chat." : "You wrote your answer instead.");
  if (e.how === "stopped") return line(false, a.secret ? "Secret not saved." : "Closed without an answer.");
  return line(false, a.secret ? "Secret not saved. A new request replaced this one." : "Something else was asked instead.");
}

const err = (c: AskCtx) => c.error ? `<div class="ask-r no err" role="alert"><span class="tick">!</span>${esc(c.error)}</div>` : "";

/** A question: each of its parts with its options. Open, an option is a control; answered, what was picked is marked. */
function question(a: Ask, c: AskCtx): string {
  const qs = a.questions ?? [], open = !a.end, off = c.live && !c.sending ? "" : " disabled";
  const picked = a.end?.how === "answered" ? a.end.picked : open ? c.picks ?? [] : [];
  // (one question with one thing to pick: a press on it is the answer, and there is nothing to send after)
  const one = qs.length === 1 && !qs[0].multiple;
  const parts = qs.map((q, i) => {
    const mine = new Set(picked[i] ?? []), role = q.multiple ? "checkbox" : "radio";
    const options = q.options.map((o, j) => {
      const inner = `<span class="${q.multiple ? "q-c" : "q-r"}"></span><span class="q-l"><b>${esc(o.label)}</b>${o.note ? `<small>${esc(o.note)}</small>` : ""}</span>`;
      return open
        ? `<button class="q-o" type="button" role="${role}" aria-checked="${mine.has(j)}" data-press="pick:${i}:${j}"${off}>${inner}</button>`
        : `<div class="q-o" role="${role}" aria-checked="${mine.has(j)}" aria-disabled="true">${inner}</div>`;
    });
    const id = `question-${a.seq}-${i}`;
    const hint = open && q.multiple ? '<small class="q-n">Pick any that fit.</small>' : "";
    const rest = !open && mine.size ? options.filter((_, j) => !mine.has(j)) : [];
    const visible = rest.length ? options.filter((_, j) => mine.has(j)) : options;
    const choices = (rows: string[]) => `<div class="q-os" role="${q.multiple ? "group" : "radiogroup"}" aria-labelledby="${id}">${rows.join("")}</div>`;
    const other = rest.length ? `<details class="ask-d"><summary>Other options</summary>${choices(rest)}</details>` : "";
    return `<div class="q"><div class="q-t" id="${id}">${md(q.text)}</div>${hint}${choices(visible)}${other}</div>`;
  }).join("");
  const missing = qs.findIndex((_, i) => !picked[i]?.length), ready = missing === -1;
  const hint = qs.length > 1 && !ready
    ? `<button type="button" class="s-link" aria-controls="question-${a.seq}-${missing}"${off}>Go to question ${missing + 1}</button>`
    : one ? "Pick one, or write your answer below." : "Or write your answer below.";
  const foot = !open ? ended(a) : `<div class="ask-b">${
    one ? "" : `<button class="cbtn solid" type="button" data-press="send"${ready ? off : " disabled"}>Send</button>`
  }<span class="q-or">${hint}</span><button class="s-link" type="button" data-press="close"${off}>Not now</button></div>`;
  const progress = open && qs.length > 1 ? `<small class="q-n" role="status">${ready ? "Ready to send" : `${picked.filter((p) => p.length).length} of ${qs.length} selected`}</small>` : "";
  return `<div class="ask q${open ? "" : " settled"}"><div class="ask-h"><span class="ask-i">${ICON.ask}</span><b>${who(a)} ${open ? "asks" : "asked"}</b>${progress}</div>${parts}${foot}${err(c)}</div>`;
}

/**
 * A secret the agent asks for: its name, what the agent says it is for, and where it goes (Io's words, from the
 * request). Open, it has the one field a secret is typed into: a password field for one that is sent to a service
 * (one line), a masked box for any other (a key of several lines fits there).
 */
function secret(a: Ask, s: Wanted, c: AskCtx): string {
  const open = !a.end, off = c.live && !c.sending ? "" : " disabled";
  const attrs = `required autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" aria-label="The secret ${esc(s.name)}" placeholder="Type or paste it here"${off}`;
  const field = s.host ? `<input class="s-in sec" type="password" ${attrs}>` : `<textarea class="s-in sec" rows="1" ${attrs}></textarea>`;
  const foot = !open ? ended(a) : `<form class="sec-form" novalidate>${field}<div class="ask-b"><button class="cbtn solid" type="button" data-press="save"${off}>Save</button><button class="cbtn ghost" type="button" data-press="close"${off}>Not now</button></div></form>`;
  // (what for is the agent's own sentence, in a place of its own; where it goes is Io's, from the request's fields)
  const more = `<p>${scope(s)}</p><p>Only the computer running Io can decrypt what you enter here. Io keeps it out of chat and doesn’t show it to ${
    a.by === "lead" ? esc(S.name) : "the agent"
  }.</p>`;
  return `<div class="ask sec${open ? "" : " settled"}"><div class="ask-h"><span class="ask-i">${ICON.key}</span><b>${who(a)} asks for a secret</b></div><dl class="facts meta"><dt>Name</dt><dd><code class="val">${
    esc(s.name)
  }</code></dd><dt>Where it goes</dt><dd>${where(s)}</dd></dl><div class="sec-said" dir="auto">${esc(s.purpose)}</div>${foot}${open ? details(more) : ""}${err(c)}</div>`;
}

/** The part of a model's server that Io opens to the agent's programs (SPEC §12): its versioned API. */
export function apiOf(url: string): string {
  const base = url.replace(/\/+$/, "");
  return /\/v[0-9]+$/.test(base) ? base : `${base}/v1`;
}

/**
 * The model the agent asks to use (SPEC §18): where the press is. What it says is Io's, from the ask's own fields
 * (the address in full, where that is, what is opened, which secret is its key), which the press signs and the door
 * holds the model to; never a sentence of the agent's. Use this model signs; Not now closes the card.
 */
function model(a: Ask, m: ModelAsked, c: AskCtx): string {
  const open = !a.end, off = c.live && !c.sending ? "" : " disabled", name = a.by === "lead" ? esc(S.name) : "the agent";
  const place = modelLocation(m.as), at = place ? place.charAt(0).toUpperCase() + place.slice(1) : "";
  // (in front: what the press sets, the model, where it is and its key; behind Details, who reads what and what is opened)
  const facts = m.to === "trial" ? `<dt>Model</dt><dd>Trial model</dd>`
    : `<dt>Model</dt><dd><code class="val">${esc(m.name ?? "Server default")}</code></dd><dt>Server URL</dt><dd><code class="val">${esc(m.to)}</code></dd>${
      m.secret ? `<dt>API key</dt><dd>Secret <code class="val">${esc(m.secret)}</code></dd>` : ""
    }${
      // (what the press allows, in front: an address out on the internet over plain HTTP is read by anyone on the way)
      m.as === "public" && /^http:\/\//i.test(m.to) ? `<dt>Connection</dt><dd class="warn">Unencrypted HTTP. Anyone between Io and the server can read the requests${m.secret ? " and API key" : ""}.</dd>` : ""
    }`;
  const more = m.to === "trial"
    ? `<p>The trial provider can read requests ${name} sends, including messages and file contents.</p>`
    : `${at ? `<p>${esc(at)}.</p>` : ""}<p>The server operator can read requests ${name} sends, including messages and file contents.</p><p>On this server, ${name}'s programs can only access <code class="val">${esc(apiOf(m.to))}</code>.</p><p>${
      m.secret ? `Io looks for the secret <code class="val">${esc(m.secret)}</code> on the computer running Io. If found, Io sends the API key only to this address.` : "No API key is sent."
    }</p>`;
  const foot = !open ? ended(a) : `<div class="ask-b"><button class="cbtn solid" type="button" data-press="use"${off}>${m.to === "trial" ? "Use trial model" : "Use this model"}</button><button class="cbtn ghost" type="button" data-press="close"${off}>Not now</button></div>${
    details(`${more}<p>If you approve, ${name} will restart with this model after the current task.</p>`)
  }`;
  return `<div class="ask mdl${open ? "" : " settled"}"><div class="ask-h"><span class="ask-i">${ICON.ask}</span><b>${who(a)} asks to ${m.to === "trial" ? "go back to the trial model" : "use another model"}</b></div><dl class="facts meta">${facts}</dl>${foot}${err(c)}</div>`;
}

/** The card for what an agent asked: a question, a secret, or the box's model. */
export function askCard(a: Ask, c: AskCtx): string {
  return a.model ? model(a, a.model, c) : a.secret ? secret(a, a.secret, c) : question(a, c);
}

export const vaultLocked = "Open Io on a device that can unlock your secrets.";
