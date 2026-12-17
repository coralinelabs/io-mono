// The gate: every screen of this browser that is not the conversation. Which one is up is a function of the stage the
// session is at, and of nothing else: a gate goes when its cause does, because it is drawn from the cause. Before a
// browser belongs to a box (a workspace, as it is called on screen): pick a name, the first way, or bring a pairing
// link, the second. A link never does anything by itself: it is a question here, answered by a press (press.ts), and
// staying is the plain button.
// In the extension's page (target.ts) a link is pasted (one opened as the app's address is put to the person as the
// same question, by the background), and where one is asked for, or this device's code is shown to be typed
// elsewhere, the gate says that this is done only in the page Io's own button opened.
import { fingerprintOf } from "../../src/core/keys.ts";
import { ICON } from "./icons.ts";
import { NAME } from "../../src/core/setup.ts";
import { $, html } from "./page.ts";
import { onPress } from "./press.ts";
import type { SessionLike as Session, Stage } from "./session.ts";
import { availability, type Availability, handoff, recoveryNote } from "./setup.ts";
import { addressOf, DOMAIN, EXTENSION, OWN_PAGE } from "./target.ts";
import { esc } from "./text.ts";

const PASTE = `<form class="g-paste" id="g-paste"><input class="s-in" id="g-link" aria-label="Pairing link" aria-describedby="g-said" placeholder="Paste a pairing link" autocapitalize="none" autocomplete="off" spellcheck="false" required><button class="cbtn solid" type="submit">Open</button></form>${
  EXTENSION ? `<p class="g-hint g-own" id="g-own">${esc(OWN_PAGE.paste)}</p>` : ""
}<p class="g-hint" id="g-said" role="status"></p>`;
const RELOAD = `<div class="g-actions"><button class="cbtn solid" type="button" id="g-reload">Reload</button></div>`;
const host = (relay: string) => relay.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
/** What a screen keeps one press away: the why, the codes, the addresses (`inner` is markup, escaped by its maker). */
const details = (inner: string) => `<details class="g-peek g-more"><summary>Details</summary>${inner}</details>`;

/** Something to tell the person while a gate is up (a link that is none): said at the gate. */
export function gateSays(text: string): boolean {
  const at = document.getElementById("g-said");
  if (at) {
    const parent = at.closest("details");
    if (parent) parent.open = true;
    at.textContent = text;
  }
  return !!at;
}

/**
 * A name picked on the homepage while this browser was still setting up another: said on that setup's screens until
 * the setup is over, since the name that was picked is not the one this browser goes on with.
 */
let picked = "";

/** Which rule a name breaks, in words: the first it breaks (what cannot be typed into the field at all is not among them). */
function broken(name: string): string {
  return name.length < 3 ? "A name has at least 3 characters."
    : name.length > 32 ? "A name has at most 32 characters."
    : !/^[a-z]/.test(name) ? "A name starts with a letter."
    : name.endsWith("-") ? "A name ends with a letter or number, not a hyphen."
    : "Lowercase letters, numbers and hyphens, 3 to 32 long.";
}

/** Draws the gate for `s` (or takes it down). `wanted`: a name the page's address brought (the homepage's claim bar). */
export function gate(s: Stage, session: Session, wanted = ""): void {
  const g = $("gate"), up = s.at !== "member" && s.at !== "loading";
  g.hidden = !up;
  $("app").classList.toggle("gated", up);
  if (s.at !== "claiming") picked = "";
  if (!up) return html(g, "");
  g.scrollTop = 0;
  g.setAttribute("role", "main");
  if (s.at === "none") return welcome(g, session, wanted);
  if (s.at === "claiming") {
    if (NAME.test(wanted) && wanted !== s.pending.name) picked = wanted;
    return handoffScreen(g, session, s);
  }
  // (a link carries the box's id, and an id holds its computer's code: said before anything is asked of anyone. A
  // question whose press acts keeps what it acts on in front, as one quiet line under it: the workspace's code, both
  // codes for a move, both addresses for another way to the same one)
  const mark = s.at === "asked" ? `<b class="fp">${esc(fingerprintOf(s.link.box))}</b>` : "";
  const now = s.at === "asked" && session.rec?.box ? `<b class="fp">${esc(fingerprintOf(session.rec.box.boxId))}</b>` : "";
  const named = session.rec?.how && "name" in session.rec.how ? ` (${esc(addressOf(session.rec.how.name))})` : "";
  const ask = (go: string, stay: string, stayFirst = false) => {
    const a = `<button class="cbtn${stayFirst ? "" : " solid"}" type="button" id="g-join">${go}</button>`, b = `<button class="cbtn${stayFirst ? " solid" : ""}" type="button" id="g-stay">${stay}</button>`;
    return `<div class="g-actions">${stayFirst ? b + a : a + b}</div>`;
  };
  const back = `To reconnect, ${EXTENSION ? "paste" : "open"} a pairing link from a browser already connected to Io.`;
  const body = s.at === "cannot" ? `<h1>Io can't open its data in this browser</h1><p>Nothing was changed. Reload to try again.</p>${details(`<p class="g-why">${esc(s.why)}</p>`)}${RELOAD}`
    : s.at === "asked" && s.does === "join" ? `<h1>Join this workspace?</h1><p>Continue only if you created this pairing link on one of your own devices.</p><p class="g-meta">Workspace ${mark}</p>${ask("Join", "Not now")}`
    : s.at === "asked" && s.does === "again" ? `<h1>Join your workspace again?</h1><p>Continue only if you restored or reinstalled Io yourself.</p>${
      details(`<p class="g-small">This browser stopped because the workspace history changed. Joining again gives this browser a new key and loads the current history.</p>`)
    }${ask("Join again", "Not now", true)}`
    : s.at === "asked" && s.does === "reach" ? `<h1>Use a different relay server?</h1><p>This link changes how this browser connects to the same workspace.</p><p class="g-meta">New server <b>${
      esc(host(s.link.relay))
    }</b><br>Current server <b>${esc(host(session.rec?.box?.relay ?? ""))}</b></p>${ask("Use new server", "Keep current server", true)}`
    // (both by their codes: after a name was brought to a new computer with its recovery key, the link from there is
    // the person's own, and the workspace this browser is in is the one before)
    : s.at === "asked" ? `<h1>A link for another workspace</h1><p>This browser will leave its current workspace. Continue only if you used your recovery key to move your Io address to another computer.</p><p class="g-meta">Current workspace ${
      now || "a workspace"
    }${named}<br>New workspace ${mark}</p>${ask("Move this browser", "Stay", true)}`
    : s.at === "joining" ? `<h1>Approve this browser</h1><p>Copy the enrollment note to a connected browser. In <strong>Settings</strong>, open <strong>Devices</strong>, paste it under <strong>Add a device</strong> and select <strong>Review</strong>. Approve only if the safety codes match.</p>
      <div class="g-actions"><button class="cbtn solid" type="button" id="g-copy-enrollment">${ICON.copy}Copy enrollment note</button><button class="cbtn" type="button" id="g-back">Stop</button></div>
      <details class="g-peek"><summary>View private enrollment note</summary>
        <textarea class="s-in" aria-label="Private enrollment note" id="g-enrollment" readonly rows="3" spellcheck="false"></textarea></details>
      <dl class="g-codes"><dt>Fingerprint</dt><dd>${esc(s.fp)}</dd><dt>Safety code</dt><dd>${esc(s.safety)}</dd></dl>
      ${EXTENSION ? `<p class="g-hint g-own">${esc(OWN_PAGE.code)}</p>` : ""}
      <details class="g-peek"><summary>First browser after recovery?</summary><p>Paste the enrollment note into the terminal that gave you the pairing link. If you closed it, run <code>~/.io/bin/io pair</code> again on the computer running Io.</p></details>
      <p class="g-wait"><span class="pulse"></span>${s.waiting ? "Waiting for approval" : "Connecting to your workspace…"}</p><p class="g-hint" id="g-said" role="status"></p>`
    : s.at === "failed" ? `<h1>Couldn't join</h1><p>${esc(s.why)}</p><div class="g-actions"><button class="cbtn solid" type="button" id="g-again">Try again</button><button class="cbtn" type="button" id="g-back">Back</button></div>`
    : s.at === "removed" ? `<h1>Signed out</h1><p>${s.own ? back : s.cleared ? `This browser's data for Io was cleared, or it signed out in another tab. ${back}` : `This browser was removed from your workspace. ${back}`}</p>${PASTE}`
    : s.at === "parted" ? `<h1>Your workspace changed</h1><p>The workspace history differs from what this browser last saw. Io stopped to protect your data. Pair this browser again only if you restored or reinstalled Io yourself.</p>${details(`<p class="g-why">${esc(s.why)}</p>`)}${PASTE}`
    // (a reload fetches the served page anew; the extension's page is the package's, and is as new as the extension)
    : s.at === "update" && s.newer && EXTENSION ? `<h1>Io in this browser is out of date</h1><p>Update the extension, then reload.</p>${RELOAD}`
    : s.at === "update" && s.newer ? `<h1>This page is out of date</h1><p>Reload to get the latest version.</p>${RELOAD}`
    : s.at === "update" ? `<h1>Update Io</h1><p>Run the installer again on the computer running Io. Then reload this page.</p>${RELOAD}`
    : `<h1>Io changed in another tab</h1><p>Reload this tab to continue.</p>${RELOAD}`;
  html(g, `<div class="g-card">${brand()}${body}</div>`);
  focusTitle(g);
  wirePaste(g, session);
  if (s.at === "joining") {
    const field = $<HTMLTextAreaElement>("g-enrollment");
    field.value = s.note;
    copyButton("g-copy-enrollment", s.note, () => gateSays(""), () => {
      field.closest("details")!.open = true;
      field.focus();
      field.select();
      gateSays("Copy the selected note using your device’s Copy command.");
    });
  }
  g.querySelector("#g-reload")?.addEventListener("click", () => location.reload());
  g.querySelector("#g-stay")?.addEventListener("click", () => session.stay());
  g.querySelector("#g-back")?.addEventListener("click", () => void session.back());
  g.querySelector("#g-again")?.addEventListener("click", () => session.again());
  // (the control is this question's own: another link is another control, at rest anew before it counts)
  const go = g.querySelector<HTMLElement>("#g-join");
  if (go && s.at === "asked") onPress(go, `go:${s.does}:${s.link.box}:${s.link.code}`, { still: () => session.stage === s, act: (p) => void session.go(p) });
}

function wirePaste(g: HTMLElement, session: Session): void {
  const input = g.querySelector<HTMLInputElement>("#g-link");
  input?.addEventListener("input", () => { $("g-said").textContent = ""; });
  input?.closest("details")?.addEventListener("toggle", () => {
    if (input.closest("details")?.open && !matchMedia("(pointer: coarse)").matches) input.focus();
  });
  g.querySelector<HTMLFormElement>("#g-paste")?.addEventListener("submit", (e) => {
    e.preventDefault();
    session.offer($<HTMLInputElement>("g-link").value);
  });
}

// ---- setup: claim a name, hand your computer the note, and it is yours ----
/** Set-up has three steps inside the app. Neither build needs to ask about an extension here. */
function brand(at = 0): string {
  const steps = ["Io address", "Recovery key", "Install Io"];
  const label = `Step ${at} of ${steps.length}`;
  return `<div class="g-head"><span class="mark" aria-hidden="true">${ICON.mark}</span>${
    at ? `<div class="g-steps" role="img" aria-label="${label}, ${steps[at - 1]}" data-label="${label}">${
      steps.map((_, i) => `<span class="${i < at ? "done" : ""}"></span>`).join("")
    }</div>` : ""
  }</div>`;
}

/** On navigation announce the new screen. Never move focus straight to a control that signs. */
function focusTitle(g: HTMLElement) {
  const title = g.querySelector("h1")!;
  title.tabIndex = -1;
  title.focus({ preventScroll: true });
}

/** Keep the label in place during feedback. A slow clipboard reply belongs only to its own screen. */
function copyButton(id: string, value: string, copied: () => void, blocked: () => void) {
  const button = $<HTMLButtonElement>(id), label = button.innerHTML;
  const visible = () => button.isConnected && !button.closest("[hidden]");
  let timer = 0;
  button.setAttribute("aria-live", "polite");
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      if (visible()) blocked();
      return;
    }
    if (!visible()) return;
    clearTimeout(timer);
    button.textContent = "Copied";
    timer = setTimeout(() => html(button, label), 1600);
    copied();
  });
}

/** What the name's field says at rest, and of an emptied field. */
const RESTING = "Lowercase letters, numbers and hyphens.";

function welcome(g: HTMLElement, session: Session, wanted: string): void {
  // (a name brought from the homepage, where the person picked it, is looked up at once: it arrives checked, and the
  // one press here goes on with it. Nothing else is done with it before that press)
  const brought = !!wanted && NAME.test(wanted);
  html(g, `<div class="g-card">${brand(1)}<h1>Your Io address</h1>
    <p id="g-intro">Choose a name for your Io address. After setup, you can connect other browsers.</p>
    <form class="g-claim" id="g-claim"><label class="g-name"><input class="s-in" id="g-name" aria-label="Name for your Io address" aria-describedby="g-domain g-hint" placeholder="you" maxlength="32"
      autocomplete="off" autocapitalize="none" spellcheck="false"><span id="g-domain">${esc(DOMAIN && `.${DOMAIN}`)}</span></label>
      <p class="g-hint" id="g-hint" role="status">${RESTING}</p>
      <button class="cbtn solid lg" type="submit" id="g-go">${brought ? "Continue" : "Claim"}</button></form>

    <details class="g-alt"><summary>Already have Io? Pair this browser</summary><p>${
    EXTENSION ? "In a connected browser, open Settings, then Devices. Choose <strong>Create a pairing link</strong> and paste it here." : "In a connected browser, open Settings, then Devices. Choose <strong>Create a pairing link</strong>. Open the link in this browser or paste it here."
  }</p>${PASTE}</details></div>`);
  wirePaste(g, session);
  const input = $<HTMLInputElement>("g-name"), hint = $("g-hint"), go = $<HTMLButtonElement>("g-go");
  let asked = 0, timer = 0;
  const alt = g.querySelector<HTMLDetailsElement>(".g-alt")!;
  const form = $("g-claim");
  // Pairing and claiming are separate routes. Keep a partly typed name when switching between them.
  alt.addEventListener("toggle", () => {
    form.hidden = alt.open;
    $("g-intro").hidden = alt.open;
    g.querySelector("h1")!.textContent = alt.open ? "Pair this browser" : "Your Io address";
    g.querySelector<HTMLElement>(".g-steps")!.hidden = alt.open;
    alt.querySelector("summary")!.textContent = alt.open ? "Choose a new address" : "Already have Io? Pair this browser";
    if (!alt.open && !matchMedia("(pointer: coarse)").matches) input.focus({ preventScroll: true });
  });
  const words: Record<Exclude<Availability, "bad">, string> = {
    free: "Available.",
    taken: "That address is taken.",
    busy: "Someone is setting up that address.",
    reserved: "That address isn't available.",
    unknown: "Couldn't check availability. You can still try to claim this address.",
  };
  /** What is said under the field, and how: an answer that is a yes, one that is a no, or (neither) a plain line. */
  const say = (text: string, ok?: boolean) => {
    hint.textContent = text;
    input.setAttribute("aria-invalid", String(ok === false));
    if (ok === undefined) delete hint.dataset.ok;
    else hint.dataset.ok = String(ok);
  };
  input.addEventListener("input", () => {
    const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]/g, "");
    const val = clean(input.value);
    if (val !== input.value) {
      const cursor = clean(input.value.slice(0, input.selectionStart ?? input.value.length)).length;
      input.value = val;
      input.setSelectionRange(cursor, cursor);
    }
    clearTimeout(timer);
    const name = input.value, n = ++asked;
    go.textContent = brought && name === wanted ? "Continue" : "Claim";
    // (an emptied field is a fresh one: its resting line, in its resting colour, and a Claim that can be pressed)
    if (!name) return void (say(RESTING), go.disabled = false);
    go.disabled = !NAME.test(name);
    say(go.disabled ? broken(name) : "Checking…");
    timer = setTimeout(async () => {
      const a = await availability(name);
      if (n !== asked) return;
      // (a name that is still being typed is told its rule plainly; one that breaks another rule is told as a no)
      if (a === "bad") say(broken(name), name.length < 3 ? undefined : false);
      else say(words[a], a === "unknown" ? undefined : a === "free");
      go.disabled = a !== "free" && a !== "unknown";
    }, 350);
  });
  $("g-claim").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (go.disabled || alt.open) return;
    const name = input.value;
    if (!NAME.test(name)) {
      say(name ? broken(name) : "Enter a name to continue.", false);
      input.focus();
      return;
    }
    ++asked;
    clearTimeout(timer);
    input.readOnly = true;
    alt.inert = true;
    form.setAttribute("aria-busy", "true");
    go.disabled = true;
    say("Claiming…");
    try {
      await session.claim(name);
    } catch (err) {
      // A refused claim can redraw this page. Show the attempted name on the current field, never on a later gate.
      if (session.stage.at !== "none" || !document.getElementById("g-name")) return;
      const current = $<HTMLInputElement>("g-name");
      current.value = name;
      current.readOnly = false;
      current.setAttribute("aria-invalid", "true");
      $("g-claim").removeAttribute("aria-busy");
      g.querySelector<HTMLDetailsElement>(".g-alt")!.inert = false;
      $("g-hint").textContent = (err as Error).message;
      $("g-hint").dataset.ok = "false";
      $<HTMLButtonElement>("g-go").disabled = false;
      current.focus();
    }
  });
  if (matchMedia("(pointer: coarse)").matches) focusTitle(g);
  else input.focus();
  // a name picked on the homepage comes in the page's own address, where anyone can put one: it fills the field and
  // is looked up, as the homepage did, and nothing else is done with it (no claim, no key) until the person presses
  if (brought) {
    input.value = wanted;
    input.dispatchEvent(new Event("input"));
  }
}

/**
 * The name's recovery key, before anything else of the setup: the person downloads or copies it, and says that they
 * have it. Only then is the handoff shown (a computer that takes the name finds its key already in the person's
 * hands), and from then on this browser keeps none of it but the public half. The screen holds the key, its two ways
 * out, and one quiet way back (a name with a typo in it is noticed here, where the name is said again).
 */
function keyScreen(g: HTMLElement, session: Session, p: Extract<Stage, { at: "claiming" }>["pending"]): void {
  html(g, `<div class="g-card wide">${brand(2)}<h1>Save your recovery key</h1>${other(p.name)}
    <p>This key recovers only your Io address, ${esc(addressOf(p.name))}. It cannot unlock your vault or restore your conversations or files.</p>
    <div class="g-keep" id="g-keep">
      <details class="g-peek"><summary>View recovery key</summary><pre class="g-cmd" id="g-recovery"></pre></details>
      <div class="g-actions"><button class="cbtn solid" type="button" id="g-file-recovery">${ICON.down}Download key</button><button class="cbtn" type="button" id="g-copy-recovery">${ICON.copy}Copy</button></div></div>
    <p class="g-hint" id="g-saved" role="status">Keep it somewhere private. Io won’t show it again after this step.</p>
    <div class="g-actions g-foot"><button class="cbtn lg" type="button" id="g-kept" disabled>I saved it</button><button class="s-link g-other" type="button" id="g-back">Choose another address</button></div></div>`);
  focusTitle(g);
  $("g-recovery").textContent = p.recovery.code;
  $("g-back").addEventListener("click", () => void session.back());
  // (what the file says is setup.ts's: the code, and how a person recovers the name with it at a new computer)
  const kept = recoveryNote(p);
  // (a download or a copy: the key turns to a kept one, and "I saved it" is the one main button from then on)
  const next = $<HTMLButtonElement>("g-kept");
  const have = () => {
    next.disabled = false;
    next.classList.add("solid");
    $("g-file-recovery").classList.remove("solid");
    $("g-keep").classList.add("kept");
  };
  $("g-file-recovery").addEventListener("click", () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([kept], { type: "text/plain" }));
    a.download = `io-recovery-key-${p.name}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    $("g-saved").textContent = "Check that the file finished downloading before continuing.";
    have();
  });
  copyButton("g-copy-recovery", p.recovery.code, () => {
    $("g-saved").textContent = "Save the key somewhere private before continuing.";
    have();
  }, () => {
    $("g-saved").textContent = "Clipboard unavailable. Download the key to continue.";
    $("g-file-recovery").focus();
  });
  // (said by the person, after the download: a save that was cancelled is simply made again first)
  next.addEventListener("click", async () => {
    next.disabled = true;
    try {
      await session.savedRecovery();
    } catch {
      if (!next.isConnected) return;
      next.disabled = false;
      $("g-saved").textContent = "Io couldn’t finish this step. Keep your key and try again.";
    }
  });
}

/** The line for a name that was picked on the homepage while `name`'s setup is under way here (above). */
const other = (name: string) =>
  picked ? `<p class="g-hint" id="g-picked" data-ok="false">You chose ${esc(addressOf(picked))} on the homepage. This browser is still setting up ${esc(addressOf(name))}.</p>` : "";

/**
 * Which way the person hands the setup to their computer, and since when they have (a press on a Copy or a Download):
 * a choice of this page's, kept across redraws of the same setup, and nothing kept anywhere.
 */
const hand = { setup: "", way: "agent" as "agent" | "terminal", at: 0 };
let ticking = 0;

function handoffScreen(g: HTMLElement, session: Session, s: Extract<Stage, { at: "claiming" }>): void {
  if (s.pending.recovery.code && !s.pending.recovery.saved && s.state === "waiting") return keyScreen(g, session, s.pending);
  const p = s.pending;
  if (hand.setup !== p.claimDigest) Object.assign(hand, { setup: p.claimDigest, way: "agent", at: 0 });
  // More than one computer answered this note: the person's installer ended with six numbers, which say which is theirs.
  if (s.state === "several") {
    html(g, `<div class="g-card wide">${brand(3)}<h1>Which computer is yours?</h1>${other(p.name)}
      <p>More than one computer answered this setup note. Select the six numbers shown by the installer on your computer. If none match, start over.</p>
      <div class="g-actions">${(s.answers ?? []).map((a, i) => `<button class="cbtn" type="button" data-answer="${i}"><b class="fp">${esc(a.numbers)}</b></button>`).join("")}</div>
      <p><button class="s-link" type="button" id="g-back">Start over</button></p></div>`);
    focusTitle(g);
    for (const b of g.querySelectorAll<HTMLElement>("[data-answer]")) {
      const a = s.answers![Number(b.dataset.answer)];
      onPress(b, `choose:${a.digest}`, { still: () => session.stage === s, act: (p) => void session.choose(p, a.digest) });
    }
    $("g-back").addEventListener("click", () => void session.back());
    return;
  }
  // A handoff that can no longer be used is not offered: what came of it, and the one thing to do next.
  if (s.state !== "waiting") {
    const ran = s.state === "expired";
    // A new note keeps the recovery key but cannot continue an earlier note's unfinished workspace.
    const late = p.answered
      ? "A computer answered, but this browser couldn’t connect in time. A new note starts a fresh workspace on that computer. Your recovery key stays the same."
      : "No computer answered in time. Your recovery key stays the same.";
    html(g, `<div class="g-card wide">${brand(3)}<h1>${ran ? "The setup note expired" : "That address is taken now"}</h1>
      <p>${ran ? late : `Someone claimed ${esc(addressOf(p.name))} after your setup note expired. None of your data went to them.`}</p>
      <p class="g-wait" id="g-wait" role="status"></p>
      <div class="g-actions">${ran ? `<button class="cbtn solid lg" type="button" id="g-renew">Create a new setup note</button>` : ""}<button class="cbtn${ran ? "" : " solid lg"}" type="button" id="g-back">Choose another address</button></div></div>`);
    focusTitle(g);
    $("g-back").addEventListener("click", () => void session.back());
    const renew = g.querySelector<HTMLButtonElement>("#g-renew");
    renew?.addEventListener("click", async () => {
      renew.disabled = true;
      $("g-wait").textContent = "Creating a setup note…";
      try {
        await session.claim(p.name);
      } catch (err) {
        const status = document.getElementById("g-wait") ?? document.getElementById("g-hint");
        if (status) status.textContent = (err as Error).message;
        renew.disabled = false;
      }
    });
    return;
  }
  const { text, link, line } = handoff(p);
  const until = new Date(p.until - p.ahead).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const way = (w: "agent" | "terminal", title: string, icon: string) =>
    `<button type="button" role="tab" class="g-way-b" data-way="${w}" id="g-tab-${w}" aria-controls="g-panel-${w}" aria-selected="${hand.way === w}" tabindex="${hand.way === w ? 0 : -1}">
      ${icon}${title}${w === "terminal" ? '<span class="g-explain">Run one line and paste the note when it asks.</span>' : ""}
    </button>`;
  html(g, `<div class="g-card wide">${brand(3)}<h1>Install Io</h1>${other(p.name)}
    <p><strong class="g-address">${esc(addressOf(p.name))}</strong></p>
    <div class="g-ways" role="tablist" aria-label="Installation method">${way("agent", "With an AI agent", ICON.spark)}${way("terminal", "Terminal", ICON.term)}</div>
    <div class="g-panel" role="tabpanel" id="g-panel-agent" aria-labelledby="g-tab-agent" data-for="agent"${hand.way === "agent" ? "" : " hidden"}>
      <p>On the Linux computer that will run Io, give this private setup note to an AI agent you trust.</p>
      <div class="g-actions"><button class="cbtn solid lg" type="button" id="g-copy">${ICON.copy}Copy setup note</button>
        <button class="cbtn" type="button" id="g-file">${ICON.down}Download</button></div>
      <details class="g-peek"><summary>Preview the note</summary><pre class="g-handoff" tabindex="0" id="g-text"></pre></details>
    </div>
    <div class="g-panel" role="tabpanel" id="g-panel-terminal" aria-labelledby="g-tab-terminal" data-for="terminal"${hand.way === "terminal" ? "" : " hidden"}>
      <p>Run this command on the Linux computer that will run Io. Paste the setup note only when the installer asks.</p>
      <pre class="g-cmd" id="g-cmd" tabindex="0"></pre>
      <div class="g-actions"><button class="cbtn solid" type="button" id="g-copy-cmd">${ICON.copy}Copy command</button><button class="cbtn" type="button" id="g-copy-link">${ICON.copy}Copy setup note</button></div>
    </div>
    <div class="g-manual" id="g-manual" hidden>
      <label for="g-selection" role="status">Clipboard unavailable. Copy the selected text manually.</label>
      <textarea id="g-selection" readonly spellcheck="false" rows="2"></textarea>
    </div>
    <div class="g-progress${hand.at ? " on" : ""}" id="g-progress">
      <p class="g-wait" id="g-wait"><span class="pulse"></span><span>Waiting for Io to start<span class="g-el" id="g-el"></span></span></p>
      <p class="g-small">Leave this tab open. It connects automatically when setup finishes.</p>
    </div>
    <div class="g-out"><details class="g-help" id="g-help"><summary>Need help?</summary><p class="g-small">Installation usually takes 1 to 3 minutes. If it stops, follow the installer’s instructions and try again. The setup note expires at ${esc(until)}.</p></details>
    <button class="s-link" type="button" id="g-back">Choose another address</button></div></div>`);
  focusTitle(g);
  $("g-text").textContent = text;
  $("g-cmd").textContent = line;
  const handed = () => {
    if (!hand.at) hand.at = Date.now();
    $("g-progress").classList.add("on");
    tick();
  };
  const selection = $<HTMLTextAreaElement>("g-selection");
  const clearSelection = () => {
    $("g-manual").hidden = true;
    selection.value = "";
  };
  for (const [id, what] of [["g-copy", text], ["g-copy-link", link], ["g-copy-cmd", line]]) {
    copyButton(id, what, () => {
      clearSelection();
      handed();
    }, () => {
      $("g-manual").hidden = false;
      selection.value = what;
      selection.focus();
      selection.select();
    });
  }
  selection.addEventListener("copy", () => handed());
  $("g-file").addEventListener("click", () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
    a.download = `io-handoff-${p.name}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    handed();
  });
  const tabs = [...g.querySelectorAll<HTMLElement>("[data-way]")];
  for (const b of tabs) {
    b.addEventListener("click", () => {
      hand.way = b.dataset.way as "agent" | "terminal";
      for (const t of tabs) {
        t.setAttribute("aria-selected", String(t === b));
        t.tabIndex = t === b ? 0 : -1;
      }
      clearSelection();
      for (const panel of g.querySelectorAll<HTMLElement>("[data-for]")) panel.hidden = panel.dataset.for !== hand.way;
    });
    b.addEventListener("keydown", (e) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      const next = e.key === "Home" ? tabs[0] : e.key === "End" ? tabs[1] : tabs.find((tab) => tab !== b)!;
      next.focus();
      next.click();
    });
  }
  $("g-back").addEventListener("click", () => void session.back());
  tick();
}

/** How long the computer has had the note, while this screen is up; past five minutes, the help opens by itself. */
function tick(): void {
  clearInterval(ticking);
  const draw = () => {
    const at = document.getElementById("g-el");
    if (!at || !hand.at) return void clearInterval(ticking);
    const s = Math.floor((Date.now() - hand.at) / 1000);
    at.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
    const help = document.getElementById("g-help") as HTMLDetailsElement | null;
    if (help && s >= 300 && !help.dataset.opened) (help.open = true, help.dataset.opened = "1");
  };
  if (!hand.at) return;
  draw();
  ticking = setInterval(draw, 1000);
}
