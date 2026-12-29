// Both handoffs carry the exact same ciphertext. The shell never interprets the
// request as instructions, and only the computer can inspect and approve it.
import { BROWSER_REQUEST_MOST } from "../../src/core/connect.ts";
import { ICON } from "./icons.ts";
import { html } from "./page.ts";
import { guidePath, t } from "./i18n.ts";
import { onPress } from "./press.ts";
import type { SessionLike, Stage } from "./session.ts";
import { bindMethods, bindPreview, brand, focusTitle, handoffPreview, type Method, methodTabs, onFullCopy, preferredMethod, rememberMethod, workspaceLine } from "./setup_ui.ts";
import { GUIDE_DOMAIN } from "./target.ts";
import { esc } from "./text.ts";

type Waiting = Extract<Stage, { at: "connecting" }>;
type Offer = Extract<Stage, { at: "asked" }>;
const INSPECT = "~/.io/bin/io connect <<'IO_REQUEST'";

export function browserCommand(request: string): string {
  if (!/^io-connect1\.[A-Za-z0-9_-]+$/.test(request) || request.length > BROWSER_REQUEST_MOST) throw new Error(t("Invalid browser request."));
  const lines = request.match(/.{1,512}/g)!;
  // A delimiter must never occur on its own line, even for an arbitrary valid ciphertext.
  if (lines.includes("IO_REQUEST")) throw new Error(t("Invalid browser request."));
  return `${INSPECT}\n${lines.join("\n")}\nIO_REQUEST`;
}

// Keep a large sealed block readable in a message without changing what was sent.
// Only the exact generated command can scroll separately from the instructions.
export function browserCommandIn(text: string): number {
  const start = text.lastIndexOf(INSPECT);
  if (start < 0 || (start && text[start - 1] !== "\n") || !text.endsWith("\nIO_REQUEST")) return -1;
  const command = text.slice(start);
  const request = command.split("\n").slice(1, -1).join("");
  try {
    return request.length > 1024 && browserCommand(request) === command ? start : -1;
  } catch {
    return -1;
  }
}

export function browserHandoff(request: string, method: Method): string {
  return connectionText(browserCommand(request), method);
}

/** Reading the instructions never generates an enrollment request. */
export function connectionSample(method: Method): string {
  return connectionText(`${INSPECT}\n…\nIO_REQUEST`, method);
}

function connectionText(command: string, method: Method): string {
  if (method === "terminal") return command;
  return `${t("Connect this browser to my workspace. Show me the workspace, browser and whole check code before asking for approval.")}

${t("1. Inspect only. Run the command below without a TTY as the user running Io. Use the complete heredoc. If your tool cannot send it in full (for example, an 8 KB limit), stop and ask me to use Copy command in Terminal. Use Run once for each host command. Ask me to end any timed script access first and wait for running scripts to finish.")}

${t("Explain that this grants access to chats, files and approvals. Wait for my explicit confirmation that the details match the new browser. Stop on mismatch, error or expiry.")}

${t("2. Only after I confirm, insert the approval flag and check code printed by Io before << and rerun the same heredoc. Never omit the request or split it across commands.")}

${command}`;
}

// Only the initiating tab may write the clipboard, once. A background restart
// or a second view of the same pending enrollment can always offer Copy again.
type Copy = {
  nonce: string;
  method: Method;
  finish: (text: string) => Promise<boolean>;
  cancel: () => void;
};
let pending: Copy | undefined;
export function stopCopy(): void {
  pending?.cancel();
  pending = undefined;
}

function beginCopy(nonce: string, method: Method): Copy {
  stopCopy();
  // Some browsers require the clipboard call itself to be inside the gesture.
  // The new identity and its encrypted request may take a few seconds to prepare.
  let give: ((b: Blob) => void) | undefined, cancel = () => {};
  let written: Promise<boolean> | undefined;
  try {
    if (typeof ClipboardItem === "function" && navigator.clipboard?.write) {
      const data = new Promise<Blob>((resolve, reject) => {
        give = resolve;
        cancel = () => reject(new Error(t("Connection changed")));
      });
      void data.catch(() => {});
      written = navigator.clipboard.write([new ClipboardItem({ "text/plain": data })]).then(() => true, () => false);
    }
  } catch {
    cancel();
  }
  const finish = async (text: string) => {
    if (written && give) {
      give(new Blob([text], { type: "text/plain" }));
      return await written;
    }
    if (!document.hasFocus()) return false;
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  };
  return pending = { nonce, method, finish, cancel };
}

const label = (method: Method) => method === "agent" ? t("Copy prompt") : t("Copy command");
const guide = GUIDE_DOMAIN
  ? `<a class="s-link" href="https://${esc(GUIDE_DOMAIN)}${guidePath}/extension/#link" target="_blank" rel="noopener">${t("Connection help")}</a>`
  : "";

/** An address can propose a workspace. Only the copy action starts a request. */
export function connectCard(g: HTMLElement, session: SessionLike, s: Offer, name: string): void {
  const panel = (method: Method) => `${handoffPreview(method, true)}
    <button class="cbtn solid lg" data-request="${method}" type="button">${ICON.copy}${label(method)}</button>`;
  html(g, `<div class="g-card wide g-frame g-connect">${brand(2, "connect")}
    <div class="g-main">
      <h1>${t("Connect this browser")}</h1>${workspaceLine(name)}
      ${methodTabs("connect", preferredMethod("connect"), { agent: panel("agent"), terminal: panel("terminal") })}
      <p id="g-said" role="status"></p>
    </div>
    <div class="g-out">${guide}<button type="button" class="s-link" id="g-stay">${t("Choose another address")}</button></div></div>`);
  for (const method of ["agent", "terminal"] as const) bindPreview(g, method, connectionSample(method));
  bindMethods(g, () => { g.querySelector("#g-said")!.textContent = ""; });
  for (const button of g.querySelectorAll<HTMLButtonElement>("[data-request]")) {
    const method = button.dataset.request as Method;
    const active = () => session.stage === s && button.isConnected && !button.disabled && !button.closest("[hidden]");
    onPress(button, JSON.stringify(["connect", s.link.box, s.link.code, s.link.relay, name, method]), {
      still: active,
      act: (p) => {
        const copy = beginCopy(s.link.code, method);
        for (const b of g.querySelectorAll("button")) b.disabled = true;
        button.textContent = t("Preparing…");
        button.setAttribute("aria-busy", "true");
        void session.go(p, name).catch(() => {
          if (pending === copy) stopCopy();
          if (!button.isConnected) return;
          html(button, ICON.copy + label(method));
          button.removeAttribute("aria-busy");
          for (const b of g.querySelectorAll("button")) b.disabled = false;
          g.querySelector("#g-said")!.textContent = t("Couldn’t prepare the request. Check the address and try again.");
        });
      },
    });
  }
  g.querySelector<HTMLButtonElement>("#g-stay")!.onclick = () => session.stay();
  focusTitle(g);
}

type CopyPhase = "copying" | "copied" | "manual" | "resumed";

/** A refresh or another tab has no evidence about the contents of the clipboard. */
export function handoffInstruction(method: Method, phase: CopyPhase): string {
  if (phase === "resumed") return t("Compare the code on your computer.");
  if (phase === "copying") return method === "agent" ? t("Copying prompt…") : t("Copying command…");
  const verb = phase === "copied" ? t("Paste") : t("Copy and paste");
  return method === "agent"
    ? t("{verb} into a trusted agent’s chat on the workspace computer. In Cora, choose Run once.", {verb})
    : t("{verb} the command in Terminal on your workspace computer.", {verb});
}

/** The countdown and the background connection can notice expiry in either
 * order. An approval may have gone through just before the deadline. */
export function expiredCard(g: HTMLElement, session: SessionLike, checking = false): void {
  html(g, `<div class="g-card">${brand(3, "connect")}<h1>${t("Connection request expired")}</h1>
    <p role="status">${checking ? t("Checking whether this browser was approved…")
      : t("If you already approved this browser, check the connection. Otherwise, start over.")}</p>
    <div class="g-actions"><button class="cbtn solid" type="button" id="g-again"${checking ? " disabled" : ""}>${t("Check connection")}</button>
      <button class="cbtn" type="button" id="g-back">${t("Start over")}</button></div></div>`);
  focusTitle(g);
  g.querySelector("#g-again")!.addEventListener("click", () => session.again());
  g.querySelector("#g-back")!.addEventListener("click", () => void session.back());
}

export function waitingCard(g: HTMLElement, session: SessionLike, s: Waiting): void {
  const copy = pending?.nonce === s.nonce ? pending : undefined;
  if (!copy) stopCopy();
  pending = undefined;
  html(g, `<div class="g-card wide g-frame g-connect g-approve">
    <div id="g-stage">${brand(copy ? 2 : 3, "connect")}</div>
    <div class="g-main"><h1>${copy ? t("Connect this browser") : t("Approve this browser")}</h1>
    <p id="g-instruction" aria-live="polite"></p>
    <div class="g-number">
      <div class="g-identity">${ICON.host}<bdi>${esc(s.label)}</bdi>${ICON.back}${workspaceLine(s.name)}</div>
      <strong class="g-code"><span class="sr-only">${t("Check code")} </span>${esc(s.code)}</strong>
    </div>
    <div class="g-panel">
      <p id="g-match"></p>
      <div class="g-manual" hidden><label for="g-selection" role="status">${t("Clipboard unavailable. Copy the selected text manually.")}</label>
        <textarea id="g-selection" readonly spellcheck="false"></textarea></div>
      <div class="g-actions"><button type="button" class="cbtn" id="g-copy-again" aria-live="polite"></button>
        <button type="button" class="s-link" id="g-alternative"></button></div>
    </div>
    </div>
    <div class="g-foot"><p class="g-wait"><span class="pulse"></span><span id="g-count"></span></p>
      <p id="g-said" role="status"></p>
      <button class="s-link" id="g-stop" type="button">${t("Stop waiting")}</button></div></div>`);
  const again = g.querySelector<HTMLButtonElement>("#g-copy-again")!;
  const alternate = g.querySelector<HTMLButtonElement>("#g-alternative")!;
  const stop = g.querySelector<HTMLButtonElement>("#g-stop")!;
  const manual = g.querySelector<HTMLElement>(".g-manual")!;
  const selection = g.querySelector<HTMLTextAreaElement>("textarea")!;
  const count = g.querySelector<HTMLElement>("#g-count")!, message = g.querySelector<HTMLElement>("#g-instruction")!;
  const match = g.querySelector<HTMLElement>("#g-match")!, status = g.querySelector<HTMLElement>("#g-said")!;
  const current = () => again.isConnected && session.stage.at === "connecting" && session.stage.nonce === s.nonce;
  const live = () => current() && !stop.disabled && s.expires > Date.now();
  let method = copy?.method ?? preferredMethod("connect"), feedback = 0, preparing = !!copy;
  const show = (phase: CopyPhase) => {
    clearTimeout(feedback);
    const agent = method === "agent";
    const copied = phase === "copied";
    const busy = phase === "copying";
    if (preparing && (copied || phase === "manual")) {
      preparing = false;
      html(g.querySelector("#g-stage")!, brand(3, "connect"));
      g.querySelector("h1")!.textContent = t("Approve this browser");
    }
    // (copied by hand, no copy tells this page so: the code to compare is there from the start)
    g.querySelector<HTMLElement>(".g-number")!.hidden = match.hidden = preparing && phase !== "manual";
    message.textContent = handoffInstruction(method, phase);
    match.textContent = agent
      ? t("Only confirm if the browser, address and full code match.")
      : t("If the browser, address and full code match, type y and press Enter.");
    alternate.textContent = agent ? t("Copy command") : t("Copy prompt");
    again.setAttribute("aria-disabled", String(busy));
    alternate.setAttribute("aria-disabled", String(busy));
    again.classList.toggle("solid", preparing);
    const restore = () => html(again, ICON.copy + (copied ? t("Copy again") : label(method)));
    if (copied) {
      html(again, ICON.check + (agent ? t("Prompt copied") : t("Command copied")));
      feedback = setTimeout(restore, 1600);
    } else restore();
    status.textContent = "";
    manual.hidden = phase !== "manual";
    if (manual.hidden) selection.value = "";
  };
  const report = async (text: string, write: () => Promise<boolean>) => {
    rememberMethod(method, "connect");
    show("copying");
    let ok = false;
    try { ok = await write(); } catch { /* allow manual copy */ }
    if (!live()) return;
    show(ok ? "copied" : "manual");
    if (!ok) {
      selection.value = text;
      selection.focus();
      // Keep the instructions in view, even with a long encrypted request.
      selection.setSelectionRange(0, text.length, "backward");
      selection.scrollTop = 0;
    }
  };
  onFullCopy(selection, () => {
    if (!live()) return;
    show("copied");
    focusTitle(g);
  });
  stop.onclick = () => {
    if (!current() || stop.disabled) return;
    stop.disabled = true;
    void session.back().catch(() => {
      if (!current()) return;
      stop.disabled = false;
      status.textContent = t("Couldn’t stop waiting. Try again.");
    });
  };
  const recopy = (choice: Method) => {
    if (!live() || again.getAttribute("aria-disabled") === "true") return;
    method = choice;
    const text = browserHandoff(s.request, method);
    void report(text, async () => {
      await navigator.clipboard.writeText(text);
      return true;
    });
  };
  alternate.onclick = () => recopy(method === "agent" ? "terminal" : "agent");
  again.onclick = () => recopy(method);
  focusTitle(g);
  if (!copy) show("resumed");
  else if (live()) {
    const text = browserHandoff(s.request, method);
    void report(text, () => copy.finish(text));
  } else copy.cancel();
  const tick = () => {
    if (!current()) return;
    const left = Math.ceil((s.expires - Date.now()) / 1000);
    if (left <= 0) {
      clearTimeout(feedback);
      selection.value = "";
      return expiredCard(g, session);
    }
    const time = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
    count.textContent = preparing ? t("Request expires in {time}", {time}) : t("Waiting for approval · {time} left", {time});
    setTimeout(tick, 1000);
  };
  tick();
}
