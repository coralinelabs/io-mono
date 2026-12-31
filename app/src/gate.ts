// The address lookup proposes a workspace. Only an explicit press on its handoff
// screen starts enrollment. Terminal recovery is a separate, first-browser path.
import { b64, random } from "../../src/core/bytes.ts";
import { pairLink } from "../../src/core/wire.ts";
import { connectCard, expiredCard, stopCopy, waitingCard } from "./connect.ts";
import { fingerprintOf } from "../../src/core/keys.ts";
import { composing } from "./ime.ts";
import { ICON } from "./icons.ts";
import { NAME } from "../../src/core/setup.ts";
import { $, html } from "./page.ts";
import { bindMethods, bindPreview, brand, focusTitle, handoffPreview, methodTabs, onFullCopy, preferredMethod, rememberMethod, workspaceLine } from "./setup_ui.ts";
import { onPress, REST_MS } from "./press.ts";
import type { SessionLike as Session, Stage } from "./session.ts";
import { availability, type Availability, existingWorkspace, handoff, recoveryNote } from "./setup.ts";
import { t, locale } from "./i18n.ts";
import { addressOf, DOMAIN, EXTENSION, OWN_PAGE } from "./target.ts";
import { esc } from "./text.ts";

const PASTE = `<p>${t("Paste the link from your recovery terminal. If the workspace has no devices, run")} <code>~/.io/bin/io pair</code> ${t("on the computer running Io to get a new link.")}</p>
  <form class="g-paste" id="g-paste"><input class="s-in" id="g-link" type="password" aria-label="${esc(t("Recovery pairing link"))}"
  aria-describedby="${EXTENSION ? "g-own " : ""}g-said" placeholder="${esc(t("Paste the link from Terminal"))}" autocapitalize="none" autocomplete="off" spellcheck="false" required>
  <button class="cbtn solid" type="submit">${t("Review link")}</button></form>
  ${EXTENSION ? `<p class="g-hint g-own" id="g-own">${esc(OWN_PAGE.paste)}</p>` : ""}
  <p class="g-hint" id="g-said" role="status"></p>`;
const RELOAD = `<div class="g-actions"><button class="cbtn solid" type="button" id="g-reload">${t("Reload")}</button></div>`;
const host = (relay: string) => relay ? new URL(relay).href : "";
/** What a screen keeps one press away: the why, the codes, the addresses (`inner` is markup, escaped by its maker). */
const details = (inner: string) => `<details class="g-peek g-more"><summary>${t("Details")}</summary>${inner}</details>`;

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

let joining: Extract<Stage, { at: "joining" }> | undefined;
let reconnect: string | undefined;
const joinStatus = (waiting: boolean) => waiting ? t("Waiting for approval") : t("Connecting to your workspace…");
const lowercase = (text: string) => text.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** Accept a bare name or the complete address shown in Devices. Never strip an unrelated domain or path. */
export function pastedName(raw: string, domain: string): string | undefined {
  const value = lowercase(raw.trim());
  if (/^[a-z0-9-]{1,32}$/.test(value)) return value;
  const address = value.replace(/^https:\/\//, "").replace(/\/$/, "");
  const dot = address.indexOf(".");
  if (!domain || dot < 1 || address.slice(dot + 1) !== domain) return;
  const name = address.slice(0, dot);
  return NAME.test(name) ? name : undefined;
}

/** Which rule a name breaks, in words: the first it breaks (what cannot be typed into the field at all is not among them). */
function broken(name: string): string {
  return name.length < 3 ? t("A name has at least 3 characters.")
    : name.length > 32 ? t("A name has at most 32 characters.")
    : !/^[a-z]/.test(name) ? t("A name starts with a letter.")
    : name.endsWith("-") ? t("A name ends with a letter or number, not a hyphen.")
    : t("Lowercase letters, numbers and hyphens, 3 to 32 long.");
}

/** Draws the gate for `s` (or takes it down). `wanted`: a name the page's address brought (the homepage's claim bar). */
export function gate(s: Stage, session: Session, wanted = ""): void {
  if (s.at !== "connecting") stopCopy();
  // A reconnect must not clear a recovery note selection while it is being copied.
  if (s.at === "joining" && joining && joining.note === s.note && joining.fp === s.fp && joining.safety === s.safety) {
    $("g-join-status").textContent = joinStatus(s.waiting);
    joining = s;
    return;
  }
  joining = s.at === "joining" ? s : undefined;
  const g = $("gate"), up = s.at !== "member" && s.at !== "loading";
  g.hidden = !up;
  $("app").classList.toggle("gated", up);
  if (s.at !== "claiming") picked = "";
  if (s.at === "member" || s.at === "removed") reconnect = undefined;
  if (s.at === "member" || s.at === "none" || s.at === "removed") rememberMethod();
  if (!up) return html(g, "");
  g.scrollTop = 0;
  g.setAttribute("role", "main");
  if (s.at === "none") {
    const name = reconnect;
    reconnect = undefined;
    return welcome(g, session, name ?? wanted);
  }
  if (s.at === "asked" && s.does === "join" && s.name !== undefined) {
    reconnect = s.name;
    return connectCard(g, session, s, s.name);
  }
  if (s.at === "approvedLocked") {
    html(g, `<div class="g-card g-approved">${brand(3, "connect")}
      <p class="g-meta">${t("Browser approved")}</p><h1>${t("Unlock your workspace")}</h1>${s.name ? workspaceLine(s.name) : ""}
      <p>${t("Keep this tab open. Open Io on a browser that can still unlock this workspace and leave it connected.")}</p>
      <button type="button" id="g-check" class="cbtn solid lg">${t("Check again")}</button>
      <details class="g-peek"><summary>${t("No unlocking browser left?")}</summary>
        <p>${t("Your recovery key restores your address only. It cannot decrypt your old messages or files. Keep your existing devices and data until you know which browser can unlock them.")}</p>
      </details></div>`);
    $("g-check").onclick = () => session.again();
    return focusTitle(g);
  }
  if (s.at === "connecting") {
    reconnect = s.name;
    return waitingCard(g, session, s);
  }
  if (s.at === "failed" && s.expired) return expiredCard(g, session, s.expired === "checking");
  if (s.at === "claiming") {
    reconnect = s.pending.name;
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
  const body = s.at === "cannot" ? `<h1>${t("Io can't open its data in this browser")}</h1><p>${t("Nothing was changed. Reload to try again.")}</p>${details(`<p class="g-why">${esc(s.why)}</p>`)}${RELOAD}`
    : s.at === "asked" && s.does === "join" ? `<h1>${t("Connect the first browser?")}</h1><p>${t("Continue only if you copied this link from your own terminal. You’ll approve access there.")}</p><p class="g-meta">${t("Workspace")} ${mark}</p>${ask(t("Continue"), t("Not now"))}`
    : s.at === "asked" && s.does === "again" ? `<h1>${t("Join your workspace again?")}</h1><p>${t("Continue only if you restored or reinstalled Io yourself.")}</p>${
      details(`<p class="g-small">${t("This browser stopped because the workspace history changed. Joining again gives this browser a new key and loads the current history.")}</p>`)
    }${ask(t("Join again"), t("Not now"), true)}`
    : s.at === "asked" && s.does === "reach" ? `<h1>${t("Use a different relay server?")}</h1><p>${t("This link changes how this browser connects to the same workspace.")}</p><p class="g-meta">${t("New server")} <b>${
      esc(host(s.link.relay))
    }</b><br>${t("Current server")} <b>${esc(host(session.rec?.box?.relay ?? ""))}</b></p>${ask(t("Use new server"), t("Keep current server"), true)}`
    // (both by their codes: after a name was brought to a new computer with its recovery key, the link from there is
    // the person's own, and the workspace this browser is in is the one before)
    : s.at === "asked" ? `<h1>${t("A link for another workspace")}</h1><p>${t("This browser will leave its current workspace. Continue only if you used your recovery key to move your Io address to another computer.")}</p><p class="g-meta">${t("Current workspace")} ${
      now || "a workspace"
    }${named}<br>${t("New workspace")} ${mark}</p>${ask(t("Move this browser"), t("Stay"), true)}`
    : s.at === "joining" ? `<h1>${t("Finish recovery in Terminal")}</h1><p>${t("Paste the private enrollment note into the terminal that gave you the link. Press Enter to approve this browser.")}</p>
      <div class="g-actions"><button class="cbtn solid" type="button" id="g-copy-enrollment">${ICON.copy}${t("Copy enrollment note")}</button><button class="cbtn" type="button" id="g-back">${t("Stop")}</button></div>
      <details class="g-peek"><summary>${t("View private enrollment note")}</summary>
        <textarea class="s-in" aria-label="${esc(t("Private enrollment note"))}" id="g-enrollment" readonly rows="3" spellcheck="false"></textarea></details>
      <details class="g-peek"><summary>${t("Browser identity")}</summary>
        <dl class="g-codes"><dt>${t("Safety code")}</dt><dd>${esc(s.safety)}</dd><dt>${t("Fingerprint")}</dt><dd>${esc(s.fp)}</dd></dl>
        ${EXTENSION ? `<p class="g-hint g-own">${esc(OWN_PAGE.code)}</p>` : ""}</details>
      <p class="g-wait" role="status"><span class="pulse"></span><span id="g-join-status">${joinStatus(s.waiting)}</span></p><p class="g-hint" id="g-said" role="status"></p>`
    : s.at === "failed" ? `<h1>${t("Couldn’t connect")}</h1><p>${esc(s.why)}</p><div class="g-actions"><button class="cbtn solid" type="button" id="g-again">${t("Try again")}</button><button class="cbtn" type="button" id="g-back">${t("Back")}</button></div>`
    : s.at === "removed" ? `<h1>${t("Signed out")}</h1>${
        s.own ? "" : s.cleared ? `<p>${t("This browser’s Io data was cleared, or you signed out in another tab.")}</p>` : `<p>${t("This browser was removed from your workspace.")}</p>`
      }<div class="g-actions"><button class="cbtn solid" type="button" id="g-again">${t("Connect this browser")}</button></div>`
    : s.at === "parted" ? `<h1>${t("Your workspace changed")}</h1><p>${t("The history differs from what this browser last saw. Io stopped to protect your data. Only reconnect if you restored or reinstalled Io yourself.")}</p>${details(`<p class="g-why">${esc(s.why)}</p>`)}
      <details class="g-peek"><summary>${t("Recover a workspace")}</summary>${PASTE}</details>`
    // (a reload fetches the served page anew; the extension's page is the package's, and is as new as the extension)
    : s.at === "update" && s.newer && EXTENSION ? `<h1>${t("Io in this browser is out of date")}</h1><p>${t("Update the extension, then reload.")}</p>${RELOAD}`
    : s.at === "update" && s.newer ? `<h1>${t("This page is out of date")}</h1><p>${t("Reload to get the latest version.")}</p>${RELOAD}`
    : s.at === "update" ? `<h1>${t("Update Io")}</h1><p>${t("Run the installer again on the computer running Io. Then reload this page.")}</p>${RELOAD}`
    : `<h1>${t("Io changed in another tab")}</h1><p>${t("Reload this tab to continue.")}</p>${RELOAD}`;
  html(g, `<div class="g-card">${brand()}${body}</div>`);
  focusTitle(g);
  wirePaste(g, session);
  if (s.at === "joining") {
    const field = $<HTMLTextAreaElement>("g-enrollment");
    field.value = s.note;
    copyActions().bind("g-copy-enrollment", s.note, () => gateSays(""), () => {
      field.closest("details")!.open = true;
      field.focus();
      field.select();
      gateSays(t("Copy the selected note using your device’s Copy command."));
    });
  }
  g.querySelector("#g-reload")?.addEventListener("click", () => location.reload());
  g.querySelector("#g-stay")?.addEventListener("click", () => session.stay());
  g.querySelector("#g-back")?.addEventListener("click", () => void session.back());
  g.querySelector("#g-again")?.addEventListener("click", () => {
    if (s.at === "removed") reconnect = "";
    session.again();
  });
  // (the control is this question's own: another link is another control, at rest anew before it counts)
  const go = g.querySelector<HTMLElement>("#g-join");
  if (go && s.at === "asked") onPress(go, JSON.stringify(["go", s.does, s.link.box, s.link.code, s.link.relay, s.name]), { still: () => session.stage === s, act: (p) => void session.go(p) });
}

function wirePaste(g: HTMLElement, session: Session): void {
  const input = g.querySelector<HTMLInputElement>("#g-link");
  input?.addEventListener("input", () => {
    input.removeAttribute("aria-invalid");
    $("g-said").textContent = "";
  });
  input?.closest("details")?.addEventListener("toggle", () => {
    if (input.closest("details")?.open && !matchMedia("(pointer: coarse)").matches) input.focus();
  });
  g.querySelector<HTMLFormElement>("#g-paste")?.addEventListener("submit", (e) => {
    e.preventDefault();
    session.offer($<HTMLInputElement>("g-link").value);
  });
}

/** A setup card has a single clipboard. Never let the command and the note race
 * to overwrite it, or acknowledge an old write after a change of method. */
function copyActions() {
  const buttons: HTMLButtonElement[] = [];
  let writing = false, restore = () => {};
  function bind(id: string, value: string, copied: () => void, blocked: () => void, feedback = t("Copied")) {
    const button = $<HTMLButtonElement>(id), label = button.innerHTML;
    buttons.push(button);
    button.setAttribute("aria-live", "polite");
    button.addEventListener("click", async () => {
      if (writing || button.closest("[hidden],[inert]")) return;
      restore();
      let current = true, timer = 0;
      restore = () => {
        current = false;
        clearTimeout(timer);
        html(button, label);
      };
      writing = true;
      for (const b of buttons) b.setAttribute("aria-disabled", "true");
      let ok = false;
      try {
        await navigator.clipboard.writeText(value);
        ok = true;
      } catch { /* offer a manual copy */ }
      writing = false;
      for (const b of buttons) b.removeAttribute("aria-disabled");
      if (!current || !button.isConnected || button.closest("[hidden],[inert]")) return;
      if (!ok) return blocked();
      html(button, ICON.check + feedback);
      timer = setTimeout(restore, 1600);
      copied();
    });
  }
  return { bind, reset: () => restore() };
}

/** What the name's field says at rest, and of an emptied field. */
const RESTING = t("Use 3–32 letters, numbers or hyphens. Start with a letter.");

function welcome(g: HTMLElement, session: Session, wanted: string, claimError?: string): void {
  const brought = NAME.test(wanted);
  html(g, `<div class="g-card wide g-frame g-entry">${brand(1)}<div class="g-main"><h1>${t("Your Io address")}</h1>
    <p id="g-intro">${t("Choose a new name or paste your workspace address.")}</p>
    <form class="g-claim" id="g-claim"><label class="g-name">${ICON.globe}<span class="g-stem"><span id="g-width" aria-hidden="true"></span><input class="s-in" id="g-name" aria-label="${esc(t("Io address"))}" aria-describedby="g-domain g-hint" placeholder="${esc(t("you"))}"
      autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false"></span><span id="g-domain">${esc(DOMAIN && `.${DOMAIN}`)}</span></label>
      <p class="g-hint" id="g-hint" role="status">${RESTING}</p>
      <button class="cbtn solid lg" type="submit" id="g-go" disabled>${t("Continue")}</button></form></div>
    <div class="g-routes">
      <button class="s-link" id="g-recover" type="button">${ICON.key}${t("Recover a workspace")}</button>
    </div></div>`);
  const input = $<HTMLInputElement>("g-name"), hint = $("g-hint"), go = $<HTMLButtonElement>("g-go");
  // The name and its suffix read as one address. Never append a second
  // domain to an incomplete URL or make a foreign address look local.
  const sizeField = () => {
    $("g-width").textContent = input.value.slice(0, 64) || input.placeholder;
    $("g-domain").hidden = /[^a-z0-9-]/.test(input.value);
  };
  sizeField();
  let asked = 0, timer = 0, submitted = false;
  const form = $<HTMLFormElement>("g-claim"), routes = g.querySelector<HTMLElement>(".g-routes")!;
  const resting = hint.textContent!;
  let action: "claim" | "connect" | "retry" | undefined;
  $("g-recover").onclick = () => {
    clearTimeout(timer);
    html(g, `<div class="g-card">${brand()}<h1>${t("Recover a workspace")}</h1>${PASTE}
      <div class="g-actions g-foot"><button class="s-link" type="button" id="g-return">${t("Back")}</button></div></div>`);
    wirePaste(g, session);
    $("g-return").onclick = () => welcome(g, session, input.value);
    focusTitle(g);
  };
  const words: Record<Exclude<Availability, "bad">, string> = {
    free: t("Available for a new workspace."),
    taken: t("Existing workspace. You’ll approve this browser on your computer."),
    busy: t("Someone is setting up that address."),
    reserved: t("That address isn't available."),
    unknown: t("Couldn’t check the address. Try again."),
  };
  /** What is said under the field, and how: an answer that is a yes, one that is a no, or (neither) a plain line. */
  const say = (text: string, ok?: boolean) => {
    hint.textContent = text;
    input.setAttribute("aria-invalid", String(ok === false));
    if (ok === undefined) delete hint.dataset.ok;
    else hint.dataset.ok = String(ok);
  };
  input.addEventListener("paste", (event) => {
    if (input.readOnly) return;
    // Pasting a complete address replaces any partial name already in the field.
    const raw = event.clipboardData?.getData("text/plain") ?? "";
    const name = raw.includes(".") && pastedName(raw, DOMAIN);
    if (!name) return;
    event.preventDefault();
    input.value = name;
    input.dispatchEvent(new Event("input"));
  });
  input.addEventListener("input", () => {
    clearTimeout(timer);
    const n = ++asked;
    action = undefined;
    submitted = false;
    const text = lowercase(input.value);
    const name = pastedName(text, DOMAIN) ?? text;
    if (input.value !== name) {
      const cursor = Math.min(name.length, input.selectionStart ?? name.length);
      input.value = name;
      input.setSelectionRange(cursor, cursor);
    }
    sizeField();
    go.textContent = t("Continue");
    go.disabled = true;
    if (!name) return say(resting);
    if (!NAME.test(name)) {
      say(/[^a-z0-9-]/.test(name) ? t("Enter a name or a full Io address.") : broken(name), name.length < 3 ? undefined : false);
      return;
    }
    // Enter can finish an existing-address lookup immediately. A free name must
    // first be identified as new and explicitly accepted with Create workspace.
    go.disabled = false;
    say(t("Checking…"));
    timer = setTimeout(async () => {
      if (!input.isConnected || n !== asked) return;
      const a = await availability(name);
      if (!input.isConnected || n !== asked || name !== input.value) return;
      if (a === "bad") {
        go.disabled = true;
        return say(broken(name), false);
      }
      say(words[a], a === "taken" || a === "unknown" ? undefined : a === "free");
      action = a === "taken" ? "connect" : a === "free" ? "claim" : a === "unknown" ? "retry" : undefined;
      go.textContent = action === "connect" ? t("Connect this browser")
        : action === "claim" ? t("Create workspace") : action === "retry" ? t("Try again") : t("Continue");
      go.disabled = !action;
      if (submitted && action === "connect") form.requestSubmit();
    }, 300);
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (go.disabled || input.readOnly || session.stage.at !== "none") return;
    const name = input.value;
    if (!NAME.test(name)) {
      say(name ? broken(name) : t("Enter a name to continue."), false);
      input.focus();
      return;
    }
    if (!action) {
      submitted = true;
      go.disabled = true;
      return;
    }
    if (action === "retry") return void input.dispatchEvent(new Event("input"));
    const attempt = ++asked;
    clearTimeout(timer);
    input.readOnly = true;
    routes.inert = true;
    form.setAttribute("aria-busy", "true");
    go.disabled = true;
    const connecting = action === "connect";
    say(connecting ? t("Checking workspace…") : t("Creating workspace…"));
    try {
      if (!connecting) return await session.claim(name);
      const { box, relay } = await existingWorkspace(name);
      if (!input.isConnected || attempt !== asked || input.value !== name || session.stage.at !== "none") return;
      session.offer(pairLink({ box, relay, code: b64(random(32)) }), name);
    } catch (err) {
      // A refused claim can redraw the welcome screen. Never overwrite a later lookup.
      if (session.stage.at !== "none" || attempt !== asked) return;
      if (!input.isConnected) {
        const fresh = g.querySelector<HTMLInputElement>("#g-name");
        if (connecting || !fresh || (fresh.value && fresh.value !== name)) return;
        welcome(g, session, name, (err as Error).message);
        return;
      }
      input.readOnly = false;
      form.removeAttribute("aria-busy");
      routes.inert = false;
      go.disabled = false;
      say((err as Error).message, false);
      input.focus();
    }
  });
  if (matchMedia("(pointer: coarse)").matches) focusTitle(g);
  else input.focus();
  if (brought) {
    input.value = wanted;
    sizeField();
    input.select();
    if (claimError) {
      action = "retry";
      go.disabled = false;
      go.textContent = t("Try again");
      say(claimError, false);
    } else input.dispatchEvent(new Event("input"));
  }
}

/**
 * The name's recovery key, before anything else of the setup: the person downloads or copies it, and says that they
 * have it. Only then is the handoff shown (a computer that takes the name finds its key already in the person's
 * hands), and from then on this browser keeps none of it but the public half. The screen holds the key, its two ways
 * out, and one quiet way back (a name with a typo in it is noticed here, where the name is said again).
 */
function keyScreen(g: HTMLElement, session: Session, p: Extract<Stage, { at: "claiming" }>["pending"]): void {
  html(g, `<div class="g-card wide g-frame g-save">${brand(2)}<div class="g-main"><h1>${t("Save your recovery key")}</h1>${workspaceLine(p.name)}${other(p.name)}
    <p id="g-key-tip">${t("This key restores your address. It can’t unlock your vault or restore chats or files.")}</p>
    <div class="g-keep" id="g-keep">
      <div class="g-actions"><button class="cbtn solid" type="button" id="g-file-recovery">${ICON.down}${t("Download key")}</button><button class="cbtn" type="button" id="g-copy-recovery">${ICON.copy}${t("Copy key")}</button></div>
      <details class="g-peek"><summary>${t("View recovery key")}</summary><pre class="g-cmd" id="g-recovery" tabindex="0"></pre></details></div>
    <p class="g-hint" id="g-saved" role="status">${t("Keep it private. It won’t be shown again.")}</p>
    <button class="cbtn lg" type="button" id="g-kept" disabled>${t("I saved it")}</button></div>
    <div class="g-routes"><button class="s-link g-other" type="button" id="g-back">${t("Choose another address")}</button></div></div>`);
  focusTitle(g);
  const key = $("g-recovery");
  key.textContent = p.recovery.code;
  const details = key.closest("details")!;
  const summary = details.querySelector("summary")!;
  details.ontoggle = () => { summary.textContent = details.open ? t("Hide recovery key") : t("View recovery key"); };
  details.onkeydown = (e) => {
    if (composing(e) || e.key !== "Escape" || !details.open) return;
    e.preventDefault();
    details.open = false;
    summary.focus({ preventScroll: true });
  };
  $("g-back").addEventListener("click", () => void session.back());
  // (what the file says is setup.ts's: the code, and how a person recovers the name with it at a new computer)
  const kept = recoveryNote(p);
  // (a download or a copy: the key turns to a kept one, and t("I saved it") is the one main button from then on)
  const next = $<HTMLButtonElement>("g-kept");
  const have = (message: string) => {
    if (key.closest("[inert]")) return;
    $("g-saved").textContent = message;
    next.disabled = false;
    next.classList.add("solid");
    $("g-file-recovery").classList.remove("solid");
    $("g-keep").classList.add("kept");
  };
  $("g-file-recovery").addEventListener("click", (event) => {
    if (event.detail > 1) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([kept], { type: "text/plain" }));
    a.download = `io-recovery-key-${p.name}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    have(t("Check that your key finished downloading."));
  });
  const copied = () => have(t("Save the key somewhere private before continuing."));
  onFullCopy(key, copied);
  copyActions().bind("g-copy-recovery", p.recovery.code, copied, () => {
    $("g-saved").textContent = t("Copy the selected key manually or download it.");
    details.open = true;
    key.focus();
    document.getSelection()?.selectAllChildren(key);
  });
  // (said by the person, after the download: a save that was cancelled is simply made again first)
  next.addEventListener("click", async (event) => {
    if (next.disabled || !event.isTrusted) return;
    // The next step deliberately keeps Copy in this same place. A double
    // click on t("I saved it") must not overwrite a just-copied recovery key.
    const repeated = (second: MouseEvent) => {
      if (second.detail && Math.hypot(second.clientX - event.clientX, second.clientY - event.clientY) <= 18) {
        second.preventDefault();
        second.stopImmediatePropagation();
      }
    };
    if (event.detail) g.addEventListener("click", repeated, true);
    next.disabled = true;
    $("g-keep").inert = $("g-back").inert = true;
    try {
      await session.savedRecovery();
    } catch {
      if (!next.isConnected) return;
      $("g-keep").inert = $("g-back").inert = false;
      next.disabled = false;
      $("g-saved").textContent = t("Keep your key and try again.");
    } finally {
      // Start the interval after storage finishes, even on a slow device.
      if (event.detail) setTimeout(() => g.removeEventListener("click", repeated, true), REST_MS);
    }
  });
}

/** The line for a name that was picked on the homepage while `name`'s setup is under way here (above). */
const other = (name: string) =>
  picked ? `<p class="g-hint" id="g-picked" data-ok="false">${esc(t("You chose {chosen} on the homepage. This browser is still setting up {current}.", {chosen:addressOf(picked), current:addressOf(name)}))}</p>` : "";

function handoffScreen(g: HTMLElement, session: Session, s: Extract<Stage, { at: "claiming" }>, retry = false): void {
  if (s.pending.recovery.code && !s.pending.recovery.saved && s.state === "waiting") return keyScreen(g, session, s.pending);
  const p = s.pending;
  // More than one computer answered this note: the person's installer ended with six numbers, which say which is theirs.
  if (s.state === "several") {
    html(g, `<div class="g-card wide">${brand(3)}<h1>${t("Which computer is yours?")}</h1>${other(p.name)}
      <p>${t("Several computers replied. Choose the six digits on your installer’s screen. If none match, start over.")}</p>
      <div class="g-actions">${(s.answers ?? []).map((a, i) => `<button class="cbtn" type="button" data-answer="${i}"><b class="fp">${esc(a.numbers)}</b></button>`).join("")}</div>
      <p><button class="s-link" type="button" id="g-back">${t("Start over")}</button></p></div>`);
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
      ? t("A computer answered, but this browser couldn’t connect in time. A new handoff starts a fresh workspace on that computer. Your recovery key stays the same.")
      : t("No computer answered in time. Your recovery key stays the same.");
    html(g, `<div class="g-card wide">${brand(3)}<h1>${ran ? t("The handoff expired") : t("That address is taken now")}</h1>
      <p>${ran ? late : esc(t("Someone claimed {address} after your handoff expired. None of your data went to them.", { address: addressOf(p.name) }))}</p>
      <p class="g-wait" id="g-wait" role="status"></p>
      <div class="g-actions">${ran ? `<button class="cbtn solid lg" type="button" id="g-renew">${t("Create new handoff")}</button>` : ""}<button class="cbtn${ran ? "" : " solid lg"}" type="button" id="g-back">${t("Choose another address")}</button></div></div>`);
    focusTitle(g);
    $("g-back").addEventListener("click", () => void session.back());
    const renew = g.querySelector<HTMLButtonElement>("#g-renew");
    renew?.addEventListener("click", async () => {
      renew.disabled = true;
      $("g-wait").textContent = t("Creating a handoff…");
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
  const until = new Date(p.until - p.ahead).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
  const connecting = p.answered && !retry;
  const handoffPanel = methodTabs("install", preferredMethod(), {
    agent: `${handoffPreview("agent")}
      <button class="cbtn solid lg" type="button" id="g-copy">${ICON.copy}${t("Copy prompt")}</button>`,
    terminal: `${handoffPreview("terminal")}
      <div class="g-actions"><button class="cbtn solid" type="button" id="g-copy-cmd">${ICON.copy}${t("Copy command")}</button>
        <button class="cbtn" type="button" id="g-copy-link">${ICON.copy}${t("Copy handoff")}</button></div>`,
  });
  html(g, `<div class="g-card wide g-frame g-install">${brand(3)}
    <div class="g-main">
      <h1>${t("Install Io")}</h1>${workspaceLine(p.name)}${other(p.name)}
      ${connecting ? `<p class="g-wait" role="status"><span class="pulse"></span>${t("Connecting to your workspace…")}</p>` : handoffPanel}
      <div class="g-manual" id="g-manual" hidden>
        <label for="g-selection" id="g-manual-label" role="status"></label>
        <textarea id="g-selection" readonly spellcheck="false" rows="2"></textarea>
      </div>
    </div>
    <div class="g-out">
      ${connecting ? `<button class="s-link" id="g-show-note" type="button">${t("Show handoff")}</button>` :
        `<p class="g-wait" id="g-progress" role="status" hidden></p><p class="g-small" id="g-expiry">${esc(t("Expires at {time}", {time: until}))}</p>`}
      <button class="s-link" type="button" id="g-back">${t("Choose another address")}</button>
    </div></div>`);
  focusTitle(g);
  if (connecting) {
    $("g-show-note").onclick = () => {
      if (session.stage === s) handoffScreen(g, session, s, true);
    };
    onPress($("g-back"), `leave:${p.claimDigest}`, { still: () => session.stage === s, act: () => void session.back() });
    return;
  }
  $("g-back").addEventListener("click", () => void session.back());

  const { text, link, line } = handoff(p);
  bindPreview(g, "agent", text);
  bindPreview(g, "terminal", line);
  const selection = $<HTMLTextAreaElement>("g-selection");
  const clearSelection = () => {
    $("g-manual").hidden = true;
    selection.value = "";
  };
  // A command and a note are separate pastes. Keep both targets in place
  // and move the emphasis, so a double click can't overwrite the command.
  type Item = "command" | "note" | "agent" | "file";
  const copies = copyActions();
  const handed = (item: Item) => {
    clearSelection();
    for (const fold of g.querySelectorAll<HTMLDetailsElement>(".g-read[open]")) {
      const restore = fold.contains(document.activeElement);
      fold.open = false;
      if (restore) fold.querySelector("summary")!.focus({ preventScroll: true });
    }
    $("g-expiry").hidden = true;
    $("g-progress").hidden = false;
    $("g-progress").textContent = item === "command" ? t("Run on Linux. Copy the handoff when asked.")
      : item === "note" ? t("Paste in Terminal and press Enter.")
      : item === "file" ? t("Attach it to a trusted agent’s chat on Linux.")
      : t("Paste into a trusted agent’s chat on Linux.");
    if (item === "command" || item === "note") {
      $("g-copy-cmd").classList.remove("solid");
      $("g-copy-link").classList.toggle("solid", item === "command");
    } else $("g-copy").classList.remove("solid");
  };
  let manual: Item;
  for (const [id, what, item] of [["g-copy", text, "agent"], ["g-copy-link", link, "note"], ["g-copy-cmd", line, "command"]] as const) {
    copies.bind(id, what, () => handed(item), () => {
      resetGuidance();
      for (const fold of g.querySelectorAll<HTMLDetailsElement>(".g-read[open]")) fold.open = false;
      $("g-manual-label").textContent = item === "command" ? t("Copy the selected command and run it in Terminal.")
        : item === "note" ? t("Copy the handoff. Paste only when the installer asks.")
        : t("Copy the prompt and paste it into your agent’s chat.");
      manual = item;
      $(id).closest(".g-panel")!.prepend($("g-manual"));
      $("g-manual").hidden = false;
      selection.value = what;
      selection.focus();
      selection.setSelectionRange(0, what.length, "backward");
      selection.scrollTop = 0;
    }, item === "command" ? t("Command copied") : item === "agent" ? t("Prompt copied") : t("Handoff copied"));
  }
  onFullCopy(selection, () => {
    const focus = manual === "agent" ? "g-copy" : "g-copy-link";
    handed(manual);
    $(focus).focus();
  });
  onFullCopy($("g-text"), () => { copies.reset(); handed("agent"); });
  onFullCopy($("g-cmd"), () => { copies.reset(); handed("command"); });
  $("g-file").addEventListener("click", () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
    a.download = `io-handoff-${p.name}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    copies.reset();
    handed("file");
  });
  // Switching method changes what to paste. Don't carry over the last
  // clipboard instruction when the other method can have replaced it.
  function resetGuidance() {
    copies.reset();
    clearSelection();
    $("g-expiry").hidden = false;
    $("g-copy").classList.add("solid");
    $("g-copy-cmd").classList.add("solid");
    $("g-copy-link").classList.remove("solid");
    $("g-progress").hidden = true;
  }
  bindMethods(g, resetGuidance);
}
