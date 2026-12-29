// The page script of browser use (SPEC §16): in a tab the person's own agent works in, the overlay that says so, the
// hold on the person's own input while the agent acts, the reader that gives the agent the page as text, and the
// page's own actions. One script for both browsers, in an isolated world of that tab and never in the page's own:
// Chromium's is a world the extension makes through its debugger (cdp.ts), Firefox's the content scripts' (scripted.ts).
// Nothing of the page calls into it (the page's own world has none of it), and it says three things to the background
// and nothing else: Stop and Take over, pressed on its bar, and that the page keeps taking its overlay away. The
// background takes nothing else from it, and nothing it says signs or reaches the session.
//   It judges its own document before it defines anything: a web page that is not Io's own nor an extension store
//   (web.ts, the rule the device and the driver hold too). In any other document it is not there.
//   No layer, no step: what reads the page or acts in it asks first whether the layer is up (in the document, open in
//   the top layer, pinned as it was made, nothing of the page's put above it since), and throws where it is not.
//   The layer stays only while the background says the tab is the agent's: Chromium's script takes it down when the
//   debugger has not called it for 20 s (the driver calls every 5 s while it holds the tab); Firefox's asks the
//   background every 10 s. A page that could not be told that browser use ended keeps no bar that does nothing.
//   What the agent is never given is one rule for text and picture: the value of a password, card or one-time-code
//   field and Io's own codes are not read out, and are covered, in this layer, for a picture; so is every frame.
// The hold is a convenience and not a wall: a page can cancel what it likes, and on a document that was there before
// Io came, the page's own earlier listeners hear the person's input first. Stop is the browser's (the menu, the panel,
// a keyboard shortcut, Chromium's own bar): a page's modal dialog makes this bar one nobody can press.
import { IO_CODE } from "./codes.ts";
import { allowed, type Away, DOWN } from "./web.ts";

/** Put before this script by the build: Io's own addresses, where this script is never there. */
declare const __IO_AWAY__: Away | undefined;

interface Pass {
  kind: "pointer" | "keys";
  x?: number;
  y?: number;
  until: number;
}
type Said = { t: "stop" | "take" | "fought" };
type Runtime = { sendMessage(m: unknown): Promise<unknown> };
type World = typeof globalThis & {
  __io?: unknown;
  __ioSay?: (s: string) => void;
  browser?: { runtime: Runtime; dom?: { openOrClosedShadowRoot?(el: Element): ShadowRoot | null } };
  chrome?: { runtime: Runtime; dom?: { openOrClosedShadowRoot?(el: Element): ShadowRoot | null } };
};
/** A key as the device gives it (keys.ts). */
interface Chord {
  key: string;
  code: string;
  keyCode: number;
  shift: boolean;
  control: boolean;
  alt: boolean;
  meta: boolean;
}
type Box = { left: number; top: number; width: number; height: number };

(() => {
  const w = globalThis as World;
  if (w.__io) return;
  // (its own document, judged before anything is defined: with no word from the build about Io's addresses, nowhere)
  const away = typeof __IO_AWAY__ === "object" && __IO_AWAY__ ? __IO_AWAY__ : undefined;
  if (!away || !allowed(location.href, away)) return;
  // (Chromium: a binding the debugger made in this world alone; Firefox: the content scripts' own way to the background)
  const bound = () => typeof w.__ioSay === "function";
  const background = () => bound() ? undefined : (w.browser ?? w.chrome)?.runtime;
  const say = (m: Said) => {
    try {
      if (bound()) w.__ioSay!(JSON.stringify(m));
      else void background()?.sendMessage(m)?.catch?.(() => {});
    } catch { /* the extension went away */ }
  };

  // ---- the overlay: a glow over the whole page and a bar, in the top layer, in a root of its own ----
  const host = document.createElement("div");
  const root = host.attachShadow({ mode: "closed" });
  const PINNED = "all:initial !important;position:fixed !important;inset:0 !important;width:100vw !important;height:100vh !important;" +
    "max-width:none !important;max-height:none !important;margin:0 !important;padding:0 !important;border:0 !important;" +
    "background:transparent !important;pointer-events:none !important;display:block !important;visibility:visible !important;" +
    "opacity:1 !important;z-index:2147483647 !important;overflow:visible !important;transform:none !important;filter:none !important;clip-path:none !important;";
  root.innerHTML = `<style>
    .frame{position:fixed;inset:0;pointer-events:none;box-shadow:inset 0 0 0 3px #8b7bff,inset 0 0 48px rgba(139,123,255,.55);background:rgba(139,123,255,.06);transition:opacity .3s}
    .frame.is-idle{opacity:.45}
    .bar{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);pointer-events:auto;display:flex;gap:8px;align-items:center;
      padding:7px 7px 7px 14px;border-radius:999px;background:#16122a;color:#fff;font:500 13px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;
      box-shadow:0 8px 28px rgba(0,0,0,.35);white-space:nowrap;max-width:calc(100vw - 32px)}
    .dot{flex:none;width:8px;height:8px;border-radius:50%;background:#a99bff;animation:p 1.4s ease-in-out infinite}
    .bar.is-idle .dot{animation:none;opacity:.6}
    @keyframes p{50%{opacity:.35}}
    .what{overflow:hidden;text-overflow:ellipsis;max-width:46vw}
    button{all:unset;cursor:pointer;padding:6px 12px;border-radius:999px;background:rgba(255,255,255,.14)}
    button:focus-visible{outline:2px solid #a99bff}
    button.stop{background:#e5484d}
    .frame.is-hidden,.bar.is-hidden{visibility:hidden}
    .cover{position:fixed;pointer-events:none;background:#16122a;border-radius:3px}
  </style><div class="frame"></div><div class="bar" role="status"><span class="dot"></span><span class="what"></span>
  <button class="take" type="button">Take over</button><button class="stop" type="button">Stop</button></div><div class="veil"></div>`;
  const frame = root.querySelector(".frame") as HTMLElement, bar = root.querySelector(".bar") as HTMLElement;
  const what = root.querySelector(".what") as HTMLElement, veil = root.querySelector(".veil") as HTMLElement;
  root.querySelector(".stop")!.addEventListener("click", () => say({ t: "stop" }));
  root.querySelector(".take")!.addEventListener("click", () => say({ t: "take" }));
  let name = "Cora", shown = false, ended = false, fought = false, restored = 0;
  // when the page took the layer away or kept it shut, and when it put something above it: in the last 5 s
  const taken: number[] = [], risen: number[] = [];
  // what of the page's stood in the top layer when Io's layer was last put on top of it
  const over = new Set<Element>();
  const ALLOWED_HOST_ATTRS = new Set(["style", "popover"]);
  const hostClean = () => {
    if (host.attributes.length !== 2) return false;
    for (const a of [...host.attributes]) if (!ALLOWED_HOST_ATTRS.has(a.name)) return false;
    return host.getAttribute("style") === PINNED && host.getAttribute("popover") === "manual";
  };
  const scrubHostAttrs = () => {
    for (const a of [...host.attributes]) if (!ALLOWED_HOST_ATTRS.has(a.name)) host.removeAttribute(a.name);
    if (host.getAttribute("style") !== PINNED) host.setAttribute("style", PINNED);
    if (host.getAttribute("popover") !== "manual") host.setAttribute("popover", "manual");
  };
  const shadowOf = (el: Element): ShadowRoot | null => {
    if (el === host) return null;
    try {
      const dom = w.chrome?.dom ?? w.browser?.dom;
      if (dom?.openOrClosedShadowRoot) return dom.openOrClosedShadowRoot(el) ?? null;
    } catch { /* unavailable */ }
    return el.shadowRoot ?? (el as unknown as { openOrClosedShadowRoot?: ShadowRoot }).openOrClosedShadowRoot ?? null;
  };
  const others = (): Element[] => {
    const found: Element[] = [];
    const scan = (from: ParentNode) => {
      for (const o of from.querySelectorAll(":popover-open, dialog:modal, :fullscreen")) {
        if (o !== host) found.push(o);
      }
      for (const el of from.querySelectorAll("*")) {
        if (el === host) continue;
        const sr = shadowOf(el);
        if (sr) scan(sr);
      }
    };
    scan(document);
    return found;
  };
  const open = () => {
    try {
      return host.matches(":popover-open");
    } catch {
      return false;
    }
  };
  /** One more time, now: whether that makes more than `most` in 5 s. */
  const often = (times: number[], most: number) => {
    const now = performance.now();
    while (times.length && now - times[0] > 5000) times.shift();
    times.push(now);
    return times.length > most;
  };

  /**
   * In the page, above everything of the page's own, as it is meant to look. One that is open and on top is left as it
   * is: it is closed and opened again only to go above something of the page's that came into the top layer after it.
   * `back`: the page took it away, or kept it shut. A page that keeps doing either is not fought for ever.
   */
  const raise = (back = false) => {
    if (ended || fought || !shown) return;
    const whole = host.parentNode === document.documentElement && hostClean() && open();
    if (!whole || others().some((o) => !over.has(o))) {
      // (two observers that undo each other would hold the page's thread: past 20 takings in 5 s, or 60 things put above
      // it, Io stops, takes its layer and its hold away, and says so)
      if (often(back ? taken : risen, back ? 20 : 60)) return void (fought = true, down(), say({ t: "fought" }));
      if (host.parentNode !== document.documentElement) document.documentElement?.append(host);
      scrubHostAttrs();
      try {
        if (open()) host.hidePopover();
        host.showPopover();
      } catch { /* not in a document yet, or the page says no */ }
      over.clear();
      for (const o of others()) over.add(o);
    }
    // (a document's root that came after the script, at the very start of a page, is watched from now on)
    if (watched !== document.documentElement) watch();
  };
  const down = () => {
    try {
      host.hidePopover();
    } catch { /* not open */ }
    host.remove();
  };
  /** Whether the layer stands: in the document, open in the top layer, pinned as it was made, nothing of the page's put above it since. */
  const up = () => shown && !ended && !fought && host.parentNode === document.documentElement && hostClean() && open() && !others().some((o) => !over.has(o));
  /** No layer, no step: put up once more if it is not, and where it still is not, nothing is read or done here. */
  function need(): void {
    if (!up()) raise(!host.isConnected || !open() || !hostClean());
    if (!up()) throw new Error(DOWN);
  }
  const keep = new MutationObserver((records) => {
    if (ended || fought) return;
    if (![...(document.documentElement?.children ?? [])].includes(host) || !hostClean() || records.some((r) => r.target === host)) {
      restored++;
      raise(true);
    }
  });
  let watched: Element | null = null;
  function watch(): void {
    keep.disconnect();
    keep.observe(document, { childList: true });
    watched = document.documentElement;
    if (watched) keep.observe(watched, { childList: true });
    keep.observe(host, { attributes: true });
  }
  // a page's own popover, modal dialog or full screen goes into the top layer above Io's: Io's goes back above it, once
  // for each that comes
  const onTop = () => {
    if (!shown || ended || fought) return;
    const now = others();
    for (const o of over) if (!now.includes(o)) over.delete(o);
    if (now.some((o) => !over.has(o))) raise();
  };
  addEventListener("toggle", (e) => {
    if (e.target !== host && (e as ToggleEvent).newState === "open") over.delete(e.target as Element);
    setTimeout(onTop, 0);
  }, true);
  addEventListener("fullscreenchange", () => setTimeout(onTop, 0), true);
  // (and every half second: above what the page put on top, back if it was taken away or shut unseen, idle when the
  // agent is; and whether this tab is the agent's still)
  const LEASE = 20_000;
  let called = performance.now(), ticks = 0;
  const tick = setInterval(() => {
    if (ended) return;
    if (shown && !fought && (!host.isConnected || !open() || !hostClean())) (restored++, raise(true));
    onTop();
    idle();
    if (bound()) {
      // (Chromium: the debugger has not called for a while: it left this tab, or the background is gone)
      if (performance.now() - called > LEASE) end();
    } else if (++ticks % 20 === 0) {
      // (Firefox: the background is asked; where the tab is the agent's no more, or the extension is gone, this ends)
      try {
        const asked = background()?.sendMessage({ t: "mine?" });
        if (!asked) end();
        else asked.then((mine) => void (mine || end()), () => end());
      } catch {
        end();
      }
    }
  }, 500);

  // ---- the hold: the person's input on this page waits while the agent acts, and for 15 s after its last step ----
  // The agent's own input (Chromium: trusted, through the debugger) goes through by a pass the background gives right
  // before it: at that point, for that while. Everything else that is trusted is the person's. What the page dispatches
  // itself, and what this script dispatches (Firefox), is untrusted: not the person's, and not Io's to hold. With the
  // layer down nothing is held. A copy, a cut or a paste never goes through while the agent acts: no key of the agent's
  // makes one (keys.ts), and what a page's script asks of the clipboard on the agent's click by the older way ends here.
  const POINTER = ["pointerdown", "pointerup", "pointermove", "pointerover", "pointerout", "pointerenter", "pointerleave", "mousedown", "mouseup",
    "mousemove", "mouseover", "mouseout", "mouseenter", "mouseleave", "click", "dblclick", "auxclick", "contextmenu", "wheel", "touchstart", "touchmove",
    "touchend", "dragstart", "drop"];
  const KEYS = ["keydown", "keyup", "keypress", "beforeinput", "input", "compositionstart"];
  const CLIPBOARD = ["copy", "cut", "paste"];
  const HOLD_MS = 15_000;
  let busy = 0, passes: Pass[] = [], held = 0;
  const holding = () => shown && !ended && !fought && performance.now() < busy && open();
  const idle = () => {
    if (holding()) {
      frame.classList.remove("is-idle");
      bar.classList.remove("is-idle");
    } else if (shown && !ended && !frame.classList.contains("is-idle")) {
      frame.classList.add("is-idle");
      bar.classList.add("is-idle");
      what.textContent = `${name}'s tab`;
    }
  };
  function gate(e: Event): void {
    if (!holding() || !e.isTrusted || e.target === host) return;
    const now = performance.now();
    passes = passes.filter((p) => p.until > now);
    const keys = passes.some((p) => p.kind === "keys");
    if (POINTER.includes(e.type)) {
      const m = e as MouseEvent;
      if ("clientX" in m && passes.some((p) => p.kind === "pointer" && Math.abs(m.clientX - p.x!) < 3 && Math.abs(m.clientY - p.y!) < 3)) return;
      // (a click the browser makes of a key, Enter in a form or Space on a button, has no pointer behind it)
      if (keys && e.type === "click" && (e as MouseEvent).detail === 0) return;
    } else if (keys && !CLIPBOARD.includes(e.type)) return;
    held++;
    if (e.cancelable) e.preventDefault();
    e.stopImmediatePropagation();
  }
  for (const k of [...POINTER, ...KEYS, ...CLIPBOARD]) addEventListener(k, gate, { capture: true, passive: false });

  // ---- the reader ----
  // The page as text in reading order, with a number for each thing the agent can act on, in place, as
  // [n role "name" state]. A number belongs to this document and stays with its element; a new document starts again.
  const ids = new WeakMap<Element, number>(), els = new Map<number, WeakRef<Element>>();
  let next = 1;
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "OBJECT", "EMBED"]);
  // What is never read out, and is covered in a picture (one rule for both): the value of a field for a password, a
  // card or a one-time code: by its type now or at any time before in this document (a page's own Show uncovers
  // nothing), by its autocomplete in any case of letters, or by a name or an id that says password.
  const MASK = /(^|\s)(cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year|one-time-code|current-password|new-password)(\s|$)/;
  const SAYS = /pass(word|wd|phrase|code)|pwd/i;
  const once = new WeakSet<Element>();
  const watchedShadows = new WeakSet<ShadowRoot>();
  const types = new MutationObserver((records) => {
    for (const r of records) if ((r.oldValue ?? "").toLowerCase() === "password") once.add(r.target as Element);
  });
  const watchTypes = (rootNode: Node) => {
    types.observe(rootNode, { subtree: true, attributes: true, attributeFilter: ["type"], attributeOldValue: true });
  };
  const noteShadow = (sr: ShadowRoot) => {
    if (watchedShadows.has(sr)) return;
    watchedShadows.add(sr);
    watchTypes(sr);
    for (const inp of sr.querySelectorAll('input[type="password"]')) once.add(inp);
  };
  watchTypes(document);
  function secret(el: Element): boolean {
    if ((el.getAttribute("type") ?? "").toLowerCase() === "password") once.add(el);
    return once.has(el) || MASK.test((el.getAttribute("autocomplete") ?? "").toLowerCase()) || SAYS.test(`${el.getAttribute("name") ?? ""} ${el.id}`);
  }
  const ROLES = new Set(["button", "link", "checkbox", "radio", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "switch", "textbox",
    "combobox", "searchbox", "slider", "spinbutton", "treeitem"]);
  const plain = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
  const clean = (s: string | null | undefined) => plain(s).replace(IO_CODE, "[Io's own code, not read]");
  const coded = (s: string | null | undefined) => (IO_CODE.lastIndex = 0, IO_CODE.test(s ?? ""));
  const cut = (s: string, n = 80) => s.length > n ? s.slice(0, n - 1) + "…" : s;
  const visible = (el: Element) => !el.checkVisibility || el.checkVisibility({ checkVisibilityCSS: true } as CheckVisibilityOptions);
  const textOf = (el: Element) => clean((el as HTMLElement).innerText ?? el.textContent);
  const field = (el: Element) => el as HTMLInputElement;
  function roleOf(el: Element): string {
    const r = el.getAttribute("role");
    if (r && ROLES.has(r)) return r;
    const t = el.tagName;
    if (t === "A" && el.hasAttribute("href")) return "link";
    if (t === "BUTTON" || t === "SUMMARY") return "button";
    if (t === "SELECT") return "combobox";
    if (t === "TEXTAREA") return "textbox";
    if (t === "IFRAME") return "frame";
    if (t === "INPUT") {
      const ty = (el.getAttribute("type") ?? "text").toLowerCase();
      if (ty === "hidden") return "";
      if (ty === "checkbox" || ty === "radio") return ty;
      if (/^(button|submit|reset|image)$/.test(ty)) return "button";
      if (ty === "file") return "file";
      if (ty === "range") return "slider";
      return "textbox";
    }
    if ((el as HTMLElement).isContentEditable && el.getAttribute("contenteditable") !== null) return "textbox";
    if (el.hasAttribute("onclick") || (el.hasAttribute("tabindex") && (el as HTMLElement).tabIndex >= 0)) return "clickable";
    // (a thing a site made clickable by script: the pointer changes over it, and not already over its parent)
    if (el.parentElement && getComputedStyle(el).cursor === "pointer" && getComputedStyle(el.parentElement).cursor !== "pointer") return "clickable";
    return "";
  }
  function nameOf(el: Element, role: string): string {
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const t = clean(by.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" "));
      if (t) return t;
    }
    const al = clean(el.getAttribute("aria-label"));
    if (al) return al;
    const labels = (el as HTMLInputElement).labels;
    if (labels?.length) {
      const t = clean([...labels].map((l) => textOf(l)).join(" "));
      if (t) return t;
    }
    if (role === "textbox" || role === "combobox" || role === "file") {
      const p = clean(el.getAttribute("placeholder") ?? el.getAttribute("title") ?? "");
      if (p) return p;
    }
    if (role === "frame") {
      try {
        return `frame of ${new URL((el as HTMLIFrameElement).src).host || "this page"}`;
      } catch {
        return "frame";
      }
    }
    if (el.tagName === "INPUT" && /^(button|submit|reset)$/i.test(field(el).type)) return clean(field(el).value) || field(el).type;
    if (el.tagName === "INPUT" && field(el).type === "image") return clean(el.getAttribute("alt"));
    if (role === "textbox" || role === "combobox") return "";
    const t = textOf(el);
    if (t) return t;
    const img = el.querySelector("img[alt]:not([alt=''])");
    if (img) return clean(img.getAttribute("alt"));
    const titled = el.getAttribute("title") ?? el.querySelector("[title]")?.getAttribute("title") ?? el.querySelector("[aria-label]")?.getAttribute("aria-label");
    if (clean(titled)) return clean(titled);
    // (a link that says nothing: where it leads, shortly)
    if (el.tagName === "A") {
      try {
        const u = new URL((el as HTMLAnchorElement).href);
        return "→ " + (u.origin === location.origin ? "" : u.host) + clean(u.pathname + u.search).slice(0, 40);
      } catch { /* not an address */ }
    }
    return "";
  }
  function stateOf(el: Element, role: string): string {
    const s: string[] = [];
    if (role === "textbox") {
      const ty = (el.getAttribute("type") ?? "").toLowerCase(), hid = secret(el);
      const v = el.tagName !== "INPUT" && el.tagName !== "TEXTAREA" ? textOf(el) : field(el).value ?? "";
      if (ty === "password") s.push("password");
      if (!v) s.push("empty");
      else if (hid) s.push("filled");
      else s.push(`= "${cut(clean(v), 60)}"`);
    }
    if (role === "checkbox" || role === "radio" || role === "switch") s.push((el.tagName === "INPUT" ? field(el).checked : el.getAttribute("aria-checked") === "true") ? "on" : "off");
    if (role === "combobox" && el.tagName === "SELECT") {
      const sel = el as HTMLSelectElement, o = sel.selectedOptions?.[0];
      s.push(`= "${cut(clean(o?.textContent), 40)}"`);
      s.push(sel.options.length <= 12 ? `of ${[...sel.options].map((x) => `"${cut(clean(x.textContent), 30)}"`).join(", ")}` : `of ${sel.options.length} options`);
    }
    const ex = el.getAttribute("aria-expanded");
    if (ex) s.push(ex === "true" ? "expanded" : "collapsed");
    if (el.getAttribute("aria-selected") === "true") s.push("selected");
    if (el.getAttribute("aria-pressed") === "true") s.push("pressed");
    if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") s.push("disabled");
    return s.join(", ");
  }
  const BLOCK = /^(block|flex|grid|list-item|table|table-row|table-caption|flow-root)$/;
  interface Line {
    text: string;
    y: number;
  }
  /**
   * The page's lines. `hide`: where the page draws what the reader masks: each run of text that is a code of Io's
   * (the reader says it masked, the picture covers it), and each thing to act on whose name holds one.
   */
  function walk(start: Node, hide?: Box[]): { lines: Line[]; refs: number } {
    const out = { lines: [] as Line[], cur: [] as string[], src: [] as (Text | null)[], y: 0, refs: 0 };
    const put = (s: string, from: Text | null = null) => (out.cur.push(s), out.src.push(from));
    /** The boxes of the part of a text node that a match of the line's text falls in. */
    const boxes = (n: Text, a: number, b: number) => {
      const r = document.createRange();
      r.setStart(n, Math.max(0, a));
      r.setEnd(n, Math.min(n.data.length, b));
      for (const q of r.getClientRects()) hide!.push(q);
    };
    const flush = (y: number) => {
      const raw = out.cur.join("");
      if (hide && coded(raw)) {
        IO_CODE.lastIndex = 0;
        for (let m: RegExpExecArray | null; (m = IO_CODE.exec(raw)) && m[0].length;) {
          for (let i = 0, at = 0; i < out.cur.length; at += out.cur[i++].length) {
            const n = out.src[i];
            if (n && at < m.index + m[0].length && at + out.cur[i].length > m.index) boxes(n, m.index - at, m.index + m[0].length - at);
          }
        }
      }
      const t = clean(raw);
      if (t) out.lines.push({ text: t, y: out.y });
      out.cur = [];
      out.src = [];
      out.y = y;
    };
    // (a label's words are its field's name, said in the field's bracket: not said twice)
    const visit = (node: Node, quiet: boolean): void => {
      if (node.nodeType === Node.TEXT_NODE) {
        const n = node as Text;
        if (!quiet) put(n.data, n);
        else if (hide && coded(n.data)) boxes(n, 0, n.data.length);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node as HTMLElement;
      if (el === host || SKIP.has(el.tagName) || el.hidden || el.getAttribute("aria-hidden") === "true") return;
      if (el.namespaceURI === "http://www.w3.org/2000/svg") {
        const t = clean(el.querySelector("title")?.textContent ?? el.getAttribute("aria-label") ?? "");
        if (t) put(` [image "${cut(t, 40)}"] `);
        return;
      }
      if (!visible(el)) return;
      const block = BLOCK.test(getComputedStyle(el).display) || el.tagName === "BR";
      const r = el.getBoundingClientRect(), top = r.top + scrollY, bottom = r.bottom + scrollY;
      if (block) flush(top);
      const role = roleOf(el);
      if (role) {
        let n = ids.get(el);
        if (!n) (n = next++, ids.set(el, n));
        els.set(n, new WeakRef(el));
        const name = cut(nameOf(el, role)), st = stateOf(el, role);
        // (a link or a button whose own words hold a code: the whole of it is covered)
        if (hide && role !== "textbox" && role !== "frame" && coded(plain(el.innerText ?? el.textContent))) for (const q of el.getClientRects()) hide.push(q);
        put(` [${n} ${role}${name ? ` "${name}"` : ""}${st ? ` ${st}` : ""}] `);
        out.refs++;
        if (block) flush(bottom);
        return;
      }
      const heading = /^H[1-6]$/.test(el.tagName);
      if (heading) (flush(top), put("#".repeat(+el.tagName[1]) + " "));
      else if (el.tagName === "LI") put("- ");
      else if (el.tagName === "IMG") {
        const a = clean(el.getAttribute("alt"));
        if (a) put(` [image "${cut(a, 60)}"] `);
      } else if (el.tagName === "TD" || el.tagName === "TH") {
        // (a table of data, one with a header, keeps its columns apart; a table that only lays a page out does not)
        const t = el.closest("table");
        put(t && (t.tHead || t.querySelector("th")) ? " | " : " ");
      }
      const sr = shadowOf(el);
      if (sr) noteShadow(sr);
      const hush = quiet || (el.tagName === "LABEL" && !!(el as HTMLLabelElement).control && visible((el as HTMLLabelElement).control!));
      for (const c of (sr ? sr.childNodes : el.childNodes)) visit(c, hush);
      if (block || heading) flush(bottom);
    };
    visit(start, false);
    flush(0);
    return { lines: out.lines, refs: out.refs };
  }
  /**
   * The page whole when it fits in `max` characters; otherwise from where the view is, as much as fits, with how many
   * lines are left out above and below. `text`: only the lines that hold it.
   */
  function read(o: { max?: number; text?: string } = {}): { text: string; title: string; url: string; body: string; refs: number; lines: number } {
    need();
    const max = o.max ?? 6000, all = walk(document.body ?? document.documentElement);
    let lines = all.lines, note = "";
    if (o.text) {
      const want = o.text.toLowerCase();
      lines = lines.filter((l) => l.text.toLowerCase().includes(want));
      if (!lines.length) note = `\n(nothing on the page says "${cut(clean(o.text), 60)}")`;
    }
    let body = lines.map((l) => l.text).join("\n");
    if (body.length > max) {
      let start = lines.findIndex((l) => l.y >= scrollY - 10);
      if (start < 0) start = 0;
      let size = 0, end = start;
      while (end < lines.length && size + lines[end].text.length + 1 <= max) size += lines[end++].text.length + 1;
      const above = start, below = lines.length - end;
      body = (above ? `(${above} lines above: scroll up to read them)\n` : "") + lines.slice(start, end).map((l) => l.text).join("\n") +
        (below ? `\n(${below} lines below: scroll down to read them)` : "");
    }
    // (the page's title and address apart from its lines: the background gives each to the agent as data of its own)
    const title = clean(document.title) || "(no title)", url = clean(location.href);
    return { text: `${title}\n${url}\n${body}${note}`, title, url, body: `${body}${note}`, refs: all.refs, lines: all.lines.length };
  }
  /**
   * Where the view draws what the agent is never given: the fields the reader masks, the runs of text it masks, and
   * every frame and embedded document (this script does not see into them, and a payment frame holds a card's fields).
   */
  function masked(): Box[] {
    const hide: Box[] = [];
    const each = (from: ParentNode) => {
      for (const el of from.querySelectorAll("*")) {
        if (el === host) continue;
        const t = el.tagName;
        if (t === "IFRAME" || t === "FRAME" || t === "OBJECT" || t === "EMBED" || t === "FENCEDFRAME") hide.push(el.getBoundingClientRect());
        else if (t === "INPUT" || t === "TEXTAREA") {
          const v = field(el).value ?? "";
          if ((v && secret(el)) || coded(plain(v)) || coded(plain(el.getAttribute("placeholder")))) hide.push(el.getBoundingClientRect());
        } else if (t === "SELECT" && coded(plain((el as HTMLSelectElement).selectedOptions?.[0]?.textContent))) hide.push(el.getBoundingClientRect());
        else if (((el as HTMLElement).isContentEditable && el.getAttribute("contenteditable") !== null) || el.getAttribute("role") === "textbox") {
          const v = plain((el as HTMLElement).innerText ?? el.textContent);
          if ((v && secret(el)) || coded(v)) hide.push(el.getBoundingClientRect());
        }
        const sr = shadowOf(el);
        if (sr) {
          noteShadow(sr);
          each(sr);
        }
      }
    };
    each(document);
    walk(document.body ?? document.documentElement, hide);
    return hide.filter((r) => r.width > 0 && r.height > 0 && r.left < innerWidth && r.top < innerHeight && r.left + r.width > 0 && r.top + r.height > 0);
  }
  function el(n: number): HTMLElement {
    const e = els.get(Number(n))?.deref();
    if (!e || !e.isConnected) throw new Error(`There is no [${n}] on this page now: look again.`);
    return e as HTMLElement;
  }
  const label = (n: number) => {
    const e = el(n), role = roleOf(e), name = cut(nameOf(e, role), 40);
    return `[${n} ${role}${name ? ` "${name}"` : ""}]`;
  };

  // ---- the page's own actions ----
  /** Where to press n: brought into view, a point inside it, and what is there instead if something covers it. */
  function point(n: number): { x: number; y: number; covered: string; file: boolean } {
    need();
    const e = el(n);
    e.scrollIntoView({ block: "center", inline: "center", behavior: "instant" as ScrollBehavior });
    const r = e.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) throw new Error(`[${n}] takes no room on the page: look again.`);
    const x = Math.round(r.left + Math.min(r.width / 2, 40)), y = Math.round(r.top + r.height / 2);
    const at = document.elementFromPoint(x, y);
    const covered = at && at !== e && !e.contains(at) && !at.contains(e) ? at.tagName.toLowerCase() + (at.id ? `#${at.id}` : "") : "";
    return { x, y, covered, file: e.tagName === "INPUT" && field(e).type === "file" };
  }
  /** Focuses field n, with what it holds selected, so that what is typed takes its place. */
  function focusField(n: number): boolean {
    need();
    const e = el(n);
    if (e.tagName === "INPUT" && field(e).type === "file") throw new Error(`[${n}] asks for a file from the person's computer: Io does not choose files for you. Ask the person.`);
    e.scrollIntoView({ block: "center", behavior: "instant" as ScrollBehavior });
    e.focus();
    if (typeof (e as HTMLInputElement).select === "function") (e as HTMLInputElement).select();
    else if (e.isContentEditable) getSelection()?.selectAllChildren(e);
    return document.activeElement === e || e.contains(document.activeElement);
  }
  // Firefox: no trusted input. The events a page would see from a press, made here, and the element's own activation.
  function press(n: number): string {
    need();
    const e = el(n);
    if (e.tagName === "INPUT" && field(e).type === "file") throw new Error(`[${n}] asks for a file from the person's computer: Io does not choose files for you. Ask the person.`);
    // (what it is, as the agent was shown it: said before the press, which may change it)
    const said = label(n);
    e.scrollIntoView({ block: "center", behavior: "instant" as ScrollBehavior });
    const r = e.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    e.dispatchEvent(new PointerEvent("pointerdown", o));
    e.dispatchEvent(new MouseEvent("mousedown", o));
    e.focus?.();
    e.dispatchEvent(new PointerEvent("pointerup", o));
    e.dispatchEvent(new MouseEvent("mouseup", o));
    e.click();
    return said;
  }
  /** Firefox: the element at a point of the view, pressed as above. */
  function pressAt(x: number, y: number): string {
    need();
    const e = document.elementFromPoint(x, y);
    if (!e || e === host) throw new Error("Nothing of the page is at that point.");
    let n = ids.get(e);
    if (!n) (n = next++, ids.set(e, n), els.set(n, new WeakRef(e)));
    return press(n);
  }
  function fill(n: number, text: string): string {
    need();
    const e = el(n);
    focusField(n);
    if (e.tagName === "SELECT") {
      const s = e as HTMLSelectElement, want = text.toLowerCase();
      const o = [...s.options].find((x) => clean(x.textContent) === text || x.value === text) ?? [...s.options].find((x) => clean(x.textContent).toLowerCase().includes(want));
      if (!o) throw new Error(`[${n}] has no option "${cut(text, 40)}".`);
      s.value = o.value;
      s.dispatchEvent(new Event("input", { bubbles: true }));
      s.dispatchEvent(new Event("change", { bubbles: true }));
      return `chose "${cut(clean(o.textContent), 40)}" in ${label(n)}`;
    }
    if (e.tagName !== "INPUT" && e.tagName !== "TEXTAREA") {
      document.execCommand("insertText", false, text);
      return `typed into ${label(n)}`;
    }
    field(e).value = text;
    e.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
    e.dispatchEvent(new Event("change", { bubbles: true }));
    return `typed into ${label(n)}`;
  }
  /**
   * Firefox: a key as the page would see it (keys.ts gives it, from the list); Enter in a form's field submits it, Tab
   * moves on (with Shift, back), as the browser would. The events are the page's own: no key made here is the browser's.
   */
  function key(c: Chord): boolean {
    need();
    const t = (document.activeElement ?? document.body) as HTMLElement;
    const o = { key: c.key, code: c.code, keyCode: c.keyCode, which: c.keyCode, shiftKey: c.shift, ctrlKey: c.control, altKey: c.alt, metaKey: c.meta, bubbles: true, cancelable: true, composed: true };
    const go = t.dispatchEvent(new KeyboardEvent("keydown", o)), bare = !c.control && !c.alt && !c.meta;
    if (go && bare && !c.shift && c.key === "Enter") {
      const form = (t as HTMLInputElement).form;
      if (form && t.tagName === "INPUT") form.requestSubmit();
      else if (t.tagName === "A" || t.tagName === "BUTTON") t.click();
    } else if (go && bare && c.key === "Tab") {
      const all = [...document.querySelectorAll<HTMLElement>("a[href], button, input, select, textarea, [tabindex]")].filter((x) => x.tabIndex >= 0 && visible(x) && !(x as HTMLButtonElement).disabled);
      all[(all.indexOf(t) + (c.shift ? all.length - 1 : 1)) % Math.max(1, all.length)]?.focus();
    }
    t.dispatchEvent(new KeyboardEvent("keyup", o));
    return true;
  }
  /** Scrolls what is under the middle of the view by dy pixels (the nearest part of the page that scrolls), or brings n into view. */
  function scroll(o: { n?: number; dy?: number }): string {
    need();
    if (o.n !== undefined) {
      el(o.n).scrollIntoView({ block: "center", behavior: "instant" as ScrollBehavior });
      return `brought ${label(o.n)} into view`;
    }
    let e = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    while (e && e !== document.documentElement) {
      if (/(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 1) break;
      e = e.parentElement;
    }
    const s = e && e !== document.documentElement ? e : (document.scrollingElement ?? document.documentElement);
    const before = s.scrollTop;
    s.scrollBy({ top: o.dy ?? 600, behavior: "instant" as ScrollBehavior });
    return s.scrollTop !== before ? "scrolled" : "it did not scroll: this is as far as it goes";
  }

  // ---- what the background asks of this script ----
  function show(agent?: string): boolean {
    if (ended) return false;
    if (agent) name = agent;
    shown = true;
    if (!holding()) what.textContent = `${name}'s tab`;
    raise();
    watch();
    idle();
    return true;
  }
  /** The agent acts now: the person's input is held from here until 15 s after its last step; what it does is said on the bar. */
  function acting(text: string): boolean {
    need();
    busy = performance.now() + HOLD_MS;
    what.textContent = `${name} is ${cut(text, 70)}`;
    idle();
    return true;
  }
  function pass(p: { kind: "pointer" | "keys"; x?: number; y?: number; ms?: number }): boolean {
    need();
    passes.push({ kind: p.kind, x: p.x, y: p.y, until: performance.now() + (p.ms ?? 1500) });
    return true;
  }
  function unpass(): boolean {
    passes = [];
    return true;
  }
  /**
   * For a picture of the page: the frame and the bar hidden (the hold stays), and what the agent is never given
   * covered, in this layer. With no layer there is no picture. How many covers were put up.
   */
  function hide(on: boolean): number {
    veil.textContent = "";
    if (!on) {
      frame.classList.remove("is-hidden");
      bar.classList.remove("is-hidden");
      return 0;
    }
    need();
    frame.classList.add("is-hidden");
    bar.classList.add("is-hidden");
    const boxes = masked();
    for (const r of boxes) {
      const c = document.createElement("div");
      c.className = "cover";
      c.style.left = `${r.left - 2}px`;
      c.style.top = `${r.top - 2}px`;
      c.style.width = `${r.width + 4}px`;
      c.style.height = `${r.height + 4}px`;
      veil.append(c);
    }
    return boxes.length;
  }
  /** The tab is the agent's still (the debugger's call every few seconds, which this script counts as every call is). */
  const keep_ = () => !ended;
  function end(): boolean {
    ended = true;
    keep.disconnect();
    types.disconnect();
    clearInterval(tick);
    for (const k of [...POINTER, ...KEYS, ...CLIPBOARD]) removeEventListener(k, gate, { capture: true });
    down();
    delete w.__io;
    return true;
  }
  function info(): { url: string; title: string; ready: string; shown: boolean; up: boolean; holding: boolean; held: number; restored: number; fought: boolean } {
    return { url: location.href, title: document.title, ready: document.readyState, shown, up: up(), holding: holding(), held, restored, fought };
  }

  const view = () => ({ w: innerWidth, h: innerHeight });

  // (every call from the background says that the tab is the agent's still)
  const fns: Record<string, (...a: never[]) => unknown> = { show, acting, pass, unpass, hide, end, info, view, read, point, focusField, press, pressAt, fill, key, scroll, label, keep: keep_ };
  w.__io = Object.fromEntries(Object.entries(fns).map(([k, f]) => [k, (...a: never[]) => (called = performance.now(), f(...a))]));
})();
