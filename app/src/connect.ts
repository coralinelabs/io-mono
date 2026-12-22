// Both handoffs carry the exact same ciphertext. The shell never interprets the
// request as instructions, and only the computer can inspect and approve it.
import { BROWSER_REQUEST_MOST } from "../../src/core/connect.ts";
import { ICON } from "./icons.ts";
import { html } from "./page.ts";
import { onPress } from "./press.ts";
import type { SessionLike, Stage } from "./session.ts";
import { addressOf, GUIDE_DOMAIN } from "./target.ts";
import { esc } from "./text.ts";

type Method = "agent" | "terminal";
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

Show me the workspace, browser and six-digit check number. Explain that this grants access to chats, files and approvals. Wait for my explicit confirmation that the details match the new browser. Stop on mismatch, error or expiry.

2. Only after I confirm, insert the approval flag and digits printed by Io before << and rerun the same heredoc. If you used --inspect, replace it with that flag and number and keep stdin empty.

${command}`;
}

const head = (name: string) =>
  `<div class="g-head"><span class="mark" aria-hidden="true">${ICON.mark}</span><span class="g-address">${esc(addressOf(name))}</span></div>`;

const tab = (method: Method, label: string, icon: string) =>
  `<button type="button" id="g-via-${method}" class="g-way-b" role="tab" aria-controls="g-method" data-method="${method}">${icon}${label}</button>`;

function title(g: HTMLElement): void {
  const h = g.querySelector("h1")!;
  h.tabIndex = -1;
  h.focus({ preventScroll: true });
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
const methods = `<div class="g-ways" role="tablist" aria-label="Connection method">
  ${tab("agent", "With an AI agent", ICON.spark)}${tab("terminal", "Terminal", ICON.term)}
</div>`;
const guide = GUIDE_DOMAIN
  ? `<a class="s-link" href="https://${esc(GUIDE_DOMAIN)}/extension/#link" target="_blank" rel="noopener">Connection help</a>`
  : "";

function switcher(g: HTMLElement, initial: Method, show: (method: Method) => void) {
  const ways = [...g.querySelectorAll<HTMLButtonElement>("[data-method]")];
  const select = (method: Method, focus = false) => {
    for (const w of ways) {
      const active = w.dataset.method === method;
      w.setAttribute("aria-selected", String(active));
      w.tabIndex = active ? 0 : -1;
      if (active && focus) w.focus();
    }
    g.querySelector("#g-method")!.setAttribute("aria-labelledby", "g-via-" + method);
    show(method);
  };
  for (const w of ways) {
    const method = w.dataset.method as Method;
    w.onclick = () => { if (w.tabIndex !== 0) select(method); };
    w.onkeydown = (event) => {
      if (!["Home", "End", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
      event.preventDefault();
      select(event.key === "Home" ? "agent" : event.key === "End" ? "terminal" : method === "agent" ? "terminal" : "agent", true);
    };
  }
  select(initial);
}

/** A name alone can propose a connection. The computer independently checks it. */
export function connectCard(g: HTMLElement, session: SessionLike, s: Offer, name: string): void {
  html(g, `<div class="g-card wide g-connect">${head(name)}<h1>Connect this browser</h1>
    ${methods}<div class="g-panel" id="g-method" role="tabpanel"></div>
    <div class="g-out">${guide}<button type="button" class="s-link" id="g-stay">Back</button></div></div>`);
  const body = g.querySelector<HTMLElement>("#g-method")!;
  const show = (method: Method) => {
    html(body, `<p>${method === "agent"
      ? "Give these instructions to Cora or an agent you trust on the computer running Io. You’ll compare a number before approving."
      : "Run the command in Terminal on the computer running Io. You can also use SSH. Compare the number before approving."}</p>
      <button class="cbtn solid" id="g-send-request" type="button">${ICON.copy}${label(method)}</button>
      <p id="g-said" role="status"></p>`);
    const button = body.querySelector<HTMLButtonElement>("button")!;
    onPress(button, `connect:${s.link.box}:${s.link.code}:${method}`, {
      still: () => session.stage === s && button.isConnected && !button.disabled,
      act: (p) => {
        const copy = beginCopy(s.link.code, method);
        for (const b of g.querySelectorAll("button")) b.disabled = true;
        button.textContent = "Preparing…";
        button.setAttribute("aria-busy", "true");
        void session.go(p, name).catch(() => {
          if (pending === copy) stopCopy();
          if (!button.isConnected) return;
          show(method);
          for (const b of g.querySelectorAll("button")) b.disabled = false;
          body.querySelector("#g-said")!.textContent = "Couldn’t prepare the request. Go back and check the address.";
        });
      },
    });
  };
  switcher(g, "agent", show);
  g.querySelector<HTMLButtonElement>("#g-stay")!.onclick = () => session.stay();
  title(g);
}

export function waitingCard(g: HTMLElement, session: SessionLike, s: Waiting): void {
  const copy = pending?.nonce === s.nonce ? pending : undefined;
  if (!copy) stopCopy();
  pending = undefined;
  html(g, `<div class="g-card wide g-connect">${head(s.name)}
    <h1>Check the number</h1>
    <div class="g-number"><span>${esc(s.label)}</span><strong aria-label="Check number ${esc(s.code)}">${esc(s.code)}</strong></div>
    ${methods}
    <div class="g-panel" id="g-method" role="tabpanel">
      <p id="g-instruction"></p>
      <div class="g-actions"><button type="button" class="cbtn" id="g-copy-again" aria-live="polite"></button>${guide}</div>
      <div class="g-manual" hidden><label for="g-selection" role="status">Clipboard unavailable. Copy the selected text.</label>
        <textarea id="g-selection" readonly spellcheck="false"></textarea></div>
    </div>
    <div class="g-foot"><p class="g-wait"><span class="pulse"></span><span id="g-count"></span></p>
      <button class="s-link" id="g-stop" type="button">Stop waiting</button></div>
    <p id="g-said" role="status"></p></div>`);
  const again = g.querySelector<HTMLButtonElement>("#g-copy-again")!;
  const stop = g.querySelector<HTMLButtonElement>("#g-stop")!;
  const manual = g.querySelector<HTMLElement>(".g-manual")!;
  const selection = g.querySelector<HTMLTextAreaElement>("textarea")!;
  const count = g.querySelector<HTMLElement>("#g-count")!, message = g.querySelector<HTMLElement>("#g-instruction")!;
  const status = g.querySelector<HTMLElement>("#g-said")!;
  const current = () => again.isConnected && session.stage.at === "connecting" && session.stage.nonce === s.nonce;
  const live = () => current() && !stop.disabled && s.expires > Date.now();
  let attempt = 0, feedback = 0;
  const show = (method: Method, copied: boolean) => {
    clearTimeout(feedback);
    const verb = copied ? "Paste" : "Copy and paste";
    message.textContent = method === "agent"
      ? `${verb} the instructions into your agent’s chat. With Cora, choose End now for any timed access, then Run once for each command. Confirm only if the details match.`
      : `${verb} the command in Terminal on the computer running Io. If the details match, type y and press Enter.`;
    const restore = () => html(again, ICON.copy + label(method) + (copied ? " again" : ""));
    if (copied) {
      again.textContent = "Copied";
      feedback = setTimeout(restore, 1500);
    } else restore();
    again.classList.toggle("solid", !copied);
    status.textContent = "";
  };
  const report = async (method: Method, text: string, write: () => Promise<boolean>) => {
    const id = ++attempt;
    let ok = false;
    try { ok = await write(); } catch { /* allow manual copy */ }
    if (!live() || id !== attempt) return;
    show(method, ok);
    manual.hidden = ok;
    selection.value = ok ? "" : text;
    if (!ok) {
      selection.focus();
      selection.select();
    }
  };
  stop.onclick = () => {
    if (!current() || stop.disabled) return;
    stop.disabled = true;
    void session.back().catch(() => {
      if (!current()) return;
      stop.disabled = false;
      status.textContent = "Couldn’t stop waiting. Try again.";
    });
  };
  title(g);
  const initial = copy?.method ?? "agent";
  switcher(g, initial, (method) => {
    ++attempt;
    manual.hidden = true;
    selection.value = "";
    show(method, false);
    again.onclick = () => {
      if (!live()) return;
      const text = browserHandoff(s.request, method);
      void report(method, text, async () => {
        await navigator.clipboard.writeText(text);
        return true;
      });
    };
  });
  if (copy) {
    if (live()) {
      const text = browserHandoff(s.request, initial);
      void report(initial, text, () => copy.finish(text));
    } else copy.cancel();
  }
  const tick = () => {
    if (!current()) return;
    const left = Math.ceil((s.expires - Date.now()) / 1000);
    if (left <= 0) {
      manual.hidden = true;
      selection.value = "";
      for (const b of g.querySelectorAll<HTMLButtonElement>("[data-method],#g-copy-again")) b.disabled = true;
      count.textContent = "Request expired";
      message.textContent = "Start over to get a new check number.";
      stop.textContent = "Start over";
      status.textContent = "";
      return;
    }
    count.textContent = `Expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
    setTimeout(tick, 1000);
  };
  tick();
}
