// Both handoffs carry the exact same ciphertext. The shell never interprets the
// request as instructions, and only the computer can inspect and approve it.
import { BROWSER_REQUEST_MOST } from "../../src/core/connect.ts";
import { ICON } from "./icons.ts";
import { html } from "./page.ts";
import { onPress } from "./press.ts";
import type { SessionLike, Stage } from "./session.ts";
import { bindMethods, brand, focusTitle, type Method, methodTabs, onFullCopy, preferredMethod, rememberMethod, workspaceLine } from "./setup_ui.ts";
import { GUIDE_DOMAIN } from "./target.ts";
import { esc } from "./text.ts";

type Waiting = Extract<Stage, { at: "connecting" }>;
type Offer = Extract<Stage, { at: "asked" }>;
const INSPECT = "~/.io/bin/io connect <<'IO_REQUEST'";

export function browserCommand(request: string): string {
  if (!/^io-connect1\.[A-Za-z0-9_-]+$/.test(request) || request.length > BROWSER_REQUEST_MOST) throw new Error("Invalid browser request.");
  const lines = request.match(/.{1,512}/g)!;
  // A delimiter must never occur on its own line, even for an arbitrary valid ciphertext.
  if (lines.includes("IO_REQUEST")) throw new Error("Invalid browser request.");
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
  const command = browserCommand(request);
  if (method === "terminal") return command;
  return `Connect this browser to my existing workspace as the user running Io.

1. Inspect only. Run the command below without a TTY. If your host tool has an 8 KB limit like Cora’s, omit the heredoc and run ~/.io/bin/io connect --inspect with empty stdin to read this chat. Use Run once for each host command. Ask me to end any timed script access first and wait for running scripts to finish.

Show me the workspace, browser and whole check code. Explain that this grants access to chats, files and approvals. Wait for my explicit confirmation that the details match the new browser. Stop on mismatch, error or expiry.

2. Only after I confirm, insert the approval flag and check code printed by Io before << and rerun the same heredoc. If you used --inspect, replace it with that flag and code and keep stdin empty.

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
        cancel = () => reject(new Error("Connection changed"));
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

const label = (method: Method) => method === "agent" ? "Copy instructions" : "Copy command";
const guide = GUIDE_DOMAIN
  ? `<a class="s-link" href="https://${esc(GUIDE_DOMAIN)}/extension/#link" target="_blank" rel="noopener">Connection help</a>`
  : "";

/** An address can propose a workspace. Only the copy action starts a request. */
export function connectCard(g: HTMLElement, session: SessionLike, s: Offer, name: string): void {
  const panel = (method: Method, help: string) => `<p>${help}</p>
    <button class="cbtn solid lg" data-request="${method}" type="button">${ICON.copy}${label(method)}</button>`;
  html(g, `<div class="g-card wide g-connect">${brand(2, "connect")}<h1>Connect this browser</h1>
    ${workspaceLine(name)}
    ${methodTabs("connect", preferredMethod(), {
      agent: panel("agent", "Use Cora or a trusted agent on the computer running Io. If Cora has timed script access, end it first."),
      terminal: panel("terminal", "Run one command on the computer running Io, locally or over SSH. You’ll compare a check code before approving."),
    })}
    <p id="g-said" role="status"></p>
    <div class="g-out">${guide}<button type="button" class="s-link" id="g-stay">Choose another address</button></div></div>`);
  bindMethods(g, () => { g.querySelector("#g-said")!.textContent = ""; });
  for (const button of g.querySelectorAll<HTMLButtonElement>("[data-request]")) {
    const method = button.dataset.request as Method;
    const active = () => session.stage === s && button.isConnected && !button.disabled && !button.closest("[hidden]");
    onPress(button, `connect:${s.link.box}:${s.link.code}:${method}`, {
      still: active,
      act: (p) => {
        const copy = beginCopy(s.link.code, method);
        for (const b of g.querySelectorAll("button")) b.disabled = true;
        button.textContent = "Preparing…";
        button.setAttribute("aria-busy", "true");
        void session.go(p, name).catch(() => {
          if (pending === copy) stopCopy();
          if (!button.isConnected) return;
          html(button, ICON.copy + label(method));
          button.removeAttribute("aria-busy");
          for (const b of g.querySelectorAll("button")) b.disabled = false;
          g.querySelector("#g-said")!.textContent = "Couldn’t prepare the request. Check the address and try again.";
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
  if (phase === "resumed") return "Compare these details with the ones on your Io computer.";
  if (phase === "copying") return method === "agent" ? "Copying instructions…" : "Copying command…";
  const verb = phase === "copied" ? "Paste" : "Copy and paste";
  return method === "agent"
    ? `${verb} the instructions into your agent’s chat. With Cora, choose Run once for each command.`
    : `${verb} the command in Terminal on the computer running Io, then press Enter.`;
}

/** The countdown and the background connection can notice expiry in either
 * order. An approval may have gone through just before the deadline. */
export function expiredCard(g: HTMLElement, session: SessionLike, checking = false): void {
  html(g, `<div class="g-card">${brand(3, "connect")}<h1>Connection request expired</h1>
    <p role="status">${checking ? "Checking whether this browser was approved…"
      : "If you already approved this browser, check the connection. Otherwise, start over."}</p>
    <div class="g-actions"><button class="cbtn solid" type="button" id="g-again"${checking ? " disabled" : ""}>Check connection</button>
      <button class="cbtn" type="button" id="g-back">Start over</button></div></div>`);
  focusTitle(g);
  g.querySelector("#g-again")!.addEventListener("click", () => session.again());
  g.querySelector("#g-back")!.addEventListener("click", () => void session.back());
}

export function waitingCard(g: HTMLElement, session: SessionLike, s: Waiting): void {
  const copy = pending?.nonce === s.nonce ? pending : undefined;
  if (!copy) stopCopy();
  pending = undefined;
  html(g, `<div class="g-card wide g-connect">
    <div id="g-stage">${brand(copy ? 2 : 3, "connect")}</div>
    <h1>${copy ? "Connect this browser" : "Approve this browser"}</h1>
    <p id="g-instruction" aria-live="polite"></p>
    <div class="g-number">
      ${workspaceLine(s.name)}
      <span>${esc(s.label)}</span>
      <strong class="g-code"><span class="sr-only">Check code </span>${esc(s.code)}</strong>
    </div>
    <div class="g-panel">
      <p id="g-match"></p>
      <div class="g-actions"><button type="button" class="cbtn" id="g-copy-again" aria-live="polite"></button>
        <button type="button" class="s-link" id="g-alternative"></button></div>
      <div class="g-manual" hidden><label for="g-selection" role="status">Clipboard unavailable. Copy the selected text manually.</label>
        <textarea id="g-selection" readonly spellcheck="false"></textarea></div>
    </div>
    <div class="g-foot"><p class="g-wait"><span class="pulse"></span><span id="g-count"></span></p>
      <button class="s-link" id="g-stop" type="button">Stop waiting</button></div>
    <p id="g-said" role="status"></p></div>`);
  const again = g.querySelector<HTMLButtonElement>("#g-copy-again")!;
  const alternate = g.querySelector<HTMLButtonElement>("#g-alternative")!;
  const stop = g.querySelector<HTMLButtonElement>("#g-stop")!;
  const manual = g.querySelector<HTMLElement>(".g-manual")!;
  const selection = g.querySelector<HTMLTextAreaElement>("textarea")!;
  const count = g.querySelector<HTMLElement>("#g-count")!, message = g.querySelector<HTMLElement>("#g-instruction")!;
  const match = g.querySelector<HTMLElement>("#g-match")!, status = g.querySelector<HTMLElement>("#g-said")!;
  const current = () => again.isConnected && session.stage.at === "connecting" && session.stage.nonce === s.nonce;
  const live = () => current() && !stop.disabled && s.expires > Date.now();
  let method = copy?.method ?? preferredMethod(), feedback = 0, preparing = !!copy;
  const show = (phase: CopyPhase) => {
    clearTimeout(feedback);
    const agent = method === "agent";
    const copied = phase === "copied";
    const busy = phase === "copying";
    if (preparing && copied) {
      preparing = false;
      html(g.querySelector("#g-stage")!, brand(3, "connect"));
      g.querySelector("h1")!.textContent = "Approve this browser";
    }
    // (copied by hand, no copy tells this page so: the code to compare is there from the start)
    g.querySelector<HTMLElement>(".g-number")!.hidden = match.hidden = preparing && phase !== "manual";
    message.textContent = handoffInstruction(method, phase);
    match.textContent = agent
      ? "Confirm with your agent only if the workspace, browser and whole check code match. Io will open here."
      : "If the workspace, browser and whole check code match, type y and press Enter. Io will open here.";
    alternate.textContent = agent ? "Copy for Terminal" : "Copy for AI agent";
    again.setAttribute("aria-disabled", String(busy));
    alternate.setAttribute("aria-disabled", String(busy));
    again.classList.toggle("solid", preparing);
    const restore = () => html(again, ICON.copy + (copied ? "Copy again" : label(method)));
    if (copied) {
      html(again, ICON.check + (agent ? "Instructions copied" : "Command copied"));
      feedback = setTimeout(restore, 1600);
    } else restore();
    status.textContent = "";
    manual.hidden = phase !== "manual";
    if (manual.hidden) selection.value = "";
  };
  const report = async (text: string, write: () => Promise<boolean>) => {
    rememberMethod(method);
    show("copying");
    let ok = false;
    try { ok = await write(); } catch { /* allow manual copy */ }
    if (!live()) return;
    show(ok ? "copied" : "manual");
    if (!ok) {
      selection.value = text;
      selection.focus();
      selection.select();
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
      status.textContent = "Couldn’t stop waiting. Try again.";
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
    count.textContent = preparing ? `Request expires in ${time}` : `Waiting for approval · ${time} left`;
    setTimeout(tick, 1000);
  };
  tick();
}
