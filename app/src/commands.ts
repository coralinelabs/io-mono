// The composer's commands. "/" at the start of the composer opens a small menu above it, filtered as one types; ↑/↓
// move, Enter picks, Tab completes, Esc closes. Four of them are said to Cora as the person's message (Cora's software takes
// them as its own commands: /clear, /compact, /goal, /plan); the others act here and send nothing (/model, /stop, /settings, /help).
import { locale, t } from "./i18n.ts";
import { composing } from "./ime.ts";
import type { ModelSaid } from "../../src/core/seal.ts";
import type { ModelAnswer } from "../../src/core/wire.ts";
import { ICON } from "./icons.ts";
import { html, S } from "./page.ts";
import { onPress, type Press } from "./press.ts";
import type { ModelPress } from "./session.ts";
import { StudioPicker } from "./studio_picker.ts";
import type { ModelStudioState, StudioRPC } from "./studio_types.ts";
import { esc, hostOf } from "./text.ts";

export interface Command {
  name: string;
  /** What it does, in one line (the agent's name is put in where it says Cora). */
  about: (name: string) => string;
  /** What is typed after it, when it takes something (shown as a hint). */
  takes?: string;
  /** It is said to Cora as a message; otherwise it acts here and sends nothing. */
  sent: boolean;
}

export const COMMANDS: readonly Command[] = [
  { name: "model", about: (n) => t("Switch {name}'s model", { name: n }), takes: "name", sent: false },
  { name: "clear", about: (n) => t("Start fresh with {name}. Earlier messages stay visible.", { name: n }), sent: true },
  { name: "compact", about: (n) => t("{name} summarizes earlier messages to make room for more", { name: n }), sent: true },
  { name: "plan", about: (n) => t("Enter or leave plan mode with {name}", { name: n }), takes: "off | task", sent: true },
  { name: "goal", about: (n) => t("Give {name} a goal to keep working toward", { name: n }), takes: "goal", sent: true },
  { name: "stop", about: (n) => t("Stop what {name} is doing", { name: n }), sent: false },
  { name: "settings", about: () => t("Open Settings"), sent: false },
  { name: "help", about: () => t("List these commands"), sent: false },
];

/** A command as it was typed whole, with the words that follow it. */
function match(text: string): { cmd: Command; rest: string } | undefined {
  const m = /^\/([a-z]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  const cmd = m && COMMANDS.find((c) => c.name === m[1]);
  return cmd ? { cmd, rest: (m[2] ?? "").trim() } : undefined;
}

/** The composer's local actions include prefilling a goal when picked from the menu.
 * A submitted bare /goal goes straight through the message path for a status check. */
export function parse(text: string): { cmd: Command; rest: string } | undefined {
  const p = match(text);
  return p?.cmd.name === "goal" && !p.rest ? undefined : p;
}

/**
 * A message of the person's that is one of the commands said to Cora (as the records keep it: the person's words),
 * drawn in the conversation as a small chip. Bare `/goal` shows status. `/plan` takes none, `off`,
 * or a task. `/clear` and `/compact` take nothing.
 */
export function said(text: string): { name: "clear" | "compact" | "goal" | "plan"; rest: string } | undefined {
  const p = match(text);
  if (!p || !p.cmd.sent) return undefined;
  if ((p.cmd.name === "clear" || p.cmd.name === "compact") && p.rest) return undefined;
  return { name: p.cmd.name as "clear" | "compact" | "goal" | "plan", rest: p.rest };
}

/**
 * The menu above the composer. It opens while what is in the composer is a "/" and the start of a command's name, and
 * on /help with all of them; `pick` is told the command chosen. The composer's own Enter is taken only while it is open.
 */
export class CommandMenu {
  readonly el: HTMLElement;
  #input: HTMLTextAreaElement;
  #pick: (c: Command, toolbar: boolean) => void;
  #hint = document.createElement("div");
  #shown: Command[] = [];
  #at = 0;
  #all = false; // opened by /help: every command, until the composer changes

  constructor(input: HTMLTextAreaElement, place: HTMLElement, pick: (c: Command, toolbar: boolean) => void) {
    this.#input = input;
    this.#pick = pick;
    this.el = document.createElement("div");
    this.el.className = "cmds";
    this.el.id = "cmds";
    this.el.setAttribute("role", "listbox");
    this.el.setAttribute("aria-label", t("Commands"));
    this.el.hidden = true;
    this.#hint.className = "cmd-hint";
    this.#hint.setAttribute("aria-hidden", "true");
    this.#hint.hidden = true;
    place.prepend(this.el, this.#hint);
    this.el.addEventListener("pointermove", (e) => {
      if (e.pointerType === "touch") return;
      const option = (e.target as HTMLElement).closest<HTMLElement>("[data-cmd]");
      const at = this.#shown.findIndex((c) => c.name === option?.dataset.cmd);
      if (at >= 0 && at !== this.#at) this.#select(at, false);
    });
    this.el.addEventListener("scroll", () => this.#positionHint());
    new ResizeObserver(() => this.open && this.#select(this.#at, true)).observe(this.el);
    input.setAttribute("aria-controls", "cmds");
    input.addEventListener("input", () => (this.#all = false, this.sync()));
    // (taken before the composer's own Enter, which would send what is typed)
    input.addEventListener("keydown", (e) => this.#key(e), true);
    input.addEventListener(
      "blur",
      () =>
        setTimeout(
          () => !this.el.contains(document.activeElement) && document.activeElement !== input && this.close(),
          120,
        ),
    );
    // (a press on an option: chosen at once; the composer keeps the keyboard)
    this.el.addEventListener("pointerdown", (e) => e.preventDefault());
    this.el.addEventListener("click", (e) => {
      const o = (e.target as HTMLElement).closest<HTMLElement>("[data-cmd]");
      const c = o && COMMANDS.find((x) => x.name === o.dataset.cmd);
      if (c) this.#choose(c);
    });
  }

  get open(): boolean {
    return !this.el.hidden;
  }

  /** What the composer holds decides whether the menu shows, and what is in it. */
  sync(): void {
    const v = this.#input.value, m = /^\/([a-z]*)$/.exec(v);
    const list = this.#all ? [...COMMANDS] : m ? COMMANDS.filter((c) => c.name.startsWith(m[1])) : [];
    if (!list.length) return this.close();
    if (list.map((c) => c.name).join() !== this.#shown.map((c) => c.name).join()) this.#at = 0;
    this.#shown = list;
    this.#draw();
  }

  /** Every command, listed (/help). */
  showAll(): void {
    this.#all = true;
    this.#shown = [];
    this.sync();
  }

  close(): void {
    if (this.el.hidden) return;
    this.el.hidden = this.#hint.hidden = true;
    this.#input.classList.remove("filtering");
    this.#all = false;
    this.#shown = [];
    this.#input.removeAttribute("aria-activedescendant");
    this.#input.setAttribute("aria-expanded", "false");
    document.getElementById("command-toggle")?.setAttribute("aria-expanded", "false");
  }

  #draw(): void {
    html(this.el, this.#shown.map((c) => {
      const help = esc(c.about(S.name));
      return `<button type="button" class="cmd" role="option" id="cmd-${c.name}" data-cmd="${c.name}" aria-selected="false"
        aria-label="${c.name}" aria-description="${help}" tabindex="-1">${c.name}<span>${help}</span></button>`;
    }).join(""));
    this.el.hidden = false;
    this.#input.classList.toggle("filtering", this.#input.value === "/");
    this.#input.setAttribute("aria-expanded", "true");
    document.getElementById("command-toggle")?.setAttribute("aria-expanded", "true");
    this.#select(this.#at, true);
  }

  #select(at: number, reveal: boolean): void {
    this.el.children[this.#at]?.setAttribute("aria-selected", "false");
    this.#at = at;
    const row = this.el.children[at];
    row.setAttribute("aria-selected", "true");
    if (reveal) row.scrollIntoView({ block: "nearest" });
    this.#input.setAttribute("aria-activedescendant", row.id);
    this.#hint.textContent = this.#shown[at].about(S.name);
    this.#positionHint();
  }

  // The help sits outside the scrolling list. Keep it clear of the composer at the bottom.
  #positionHint(): void {
    const row = this.el.children[this.#at] as HTMLElement | undefined;
    if (!row || !this.open) return;
    const top = row.offsetTop - this.el.scrollTop;
    this.#hint.hidden = top + row.offsetHeight <= 0 || top >= this.el.clientHeight;
    const above = Math.max(this.#hint.offsetHeight, this.el.clientHeight - Math.max(0, top));
    this.#hint.style.bottom = `calc(100% + ${8 + above}px)`;
  }

  #key(e: KeyboardEvent): void {
    if (!this.open || composing(e) || !!document.querySelector("dialog[open]")) return;
    // Let the form submit an exact status query. Prefixes and Tab still complete the command.
    if (e.key === "Enter" && !e.shiftKey && !this.#all && this.#input.value === "/goal") return;
    const n = this.#shown.length, choice = this.#shown[this.#at];
    const partialClear = choice.name === "clear" && this.#input.value !== "/clear";
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      this.#select((this.#at + (e.key === "ArrowDown" ? 1 : n - 1)) % n, true);
    } else if (!e.shiftKey && !this.#all && (e.key === "Tab" || (e.key === "Enter" && partialClear))) {
      // An ambiguous prefix such as /c must not clear the conversation on a single Enter.
      // Tab completes a typed command but navigates normally when the toolbar opened the list.
      this.close();
      this.#input.value = `/${choice.name} `;
      this.#input.dispatchEvent(new Event("input", { bubbles: true }));
    } else if (e.key === "Enter" && !e.shiftKey) this.#choose(choice);
    else if (e.key === "Escape") this.close();
    else return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  #choose(c: Command): void {
    const toolbar = this.#all;
    this.close();
    this.#pick(c, toolbar);
  }
}

export interface ModelPickerActions {
  connected(): boolean;
  studio?(): Promise<ModelStudioState | undefined>;
  currentGraph?(): ModelStudioState | undefined;
  freshContext?: StudioRPC["freshContext"];
  activateGraph?: StudioRPC["activateGraph"];
  saveGraph?: StudioRPC["saveGraph"];
  switchedGraph?(state: ModelStudioState): void;
  current(): ModelSaid | undefined;
  secrets(): Promise<{ model?: ModelSaid }>;
  lookModel(q: { url: string; name?: string }): Promise<ModelAnswer>;
  model(p: Press, q: ModelPress, shown?: number): Promise<ModelAnswer>;
  openPreferences(): void;
  explain(e: unknown, signed: boolean): string;
  note(text: string): void;
  onSwitched(): void;
}

/**
 * The composer and /model share a picker. Hosts with Model Studio offer saved graphs and quick changes
 * to the lead model. Older hosts retain their endpoint picker. Each switch needs a rested press.
 */
export class ModelPicker {
  readonly el: HTMLElement;
  #input: HTMLTextAreaElement;
  #act: ModelPickerActions;
  #filter = "";
  #model?: ModelSaid;
  #loading = false;
  #busy = false;
  #err = "";
  #cache?: { url: string; as: string; models: { id: string; window?: number }[]; wants?: boolean; at: number };
  #seq = 0;
  #toolbar = false;
  #focusAfterLoad = false;
  #studio?: StudioPicker;
  #visit = 0;

  constructor(input: HTMLTextAreaElement, place: HTMLElement, act: ModelPickerActions) {
    this.#input = input;
    this.#act = act;
    this.el = document.createElement("div");
    this.el.className = "mpick";
    this.el.id = "mpick";
    this.el.setAttribute("role", "dialog");
    this.el.setAttribute("aria-label", t("Switch model"));
    this.el.hidden = true;
    place.prepend(this.el);

    const toggle = document.getElementById("choose-model")!;
    const outside = (target: Node) => !this.el.contains(target) && target !== this.#input && !toggle.contains(target);
    document.addEventListener("keydown", (e) => {
      if (this.el.hidden || composing(e) || !!document.querySelector("dialog[open]") || outside(e.target as Node)) return;
      // A filter is inside the composer form. Enter only moves to a result. The actual switch
      // still requires a separate, rested press, and never submits the background draft.
      if (e.key === "Enter" && (e.target === this.el.querySelector(".mp-find input") || (e.repeat && this.el.contains(e.target as Node)))) {
        e.preventDefault();
        if (!e.repeat) this.el.querySelector<HTMLElement>(".mp-i:not(:disabled,[hidden]), [data-mp-trial]:not(:disabled,[hidden])")?.focus();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.close();
        this.#input.focus();
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const filter = this.el.querySelector(".mp-find input");
        const items = [...this.el.querySelectorAll<HTMLElement>(filter
          ? ".mp-i:not(:disabled,[hidden]), [data-mp-trial]:not(:disabled,[hidden])"
          : ".mp-i:not(:disabled,[hidden]), .mp-act:not(:disabled,[hidden])")];
        if (!items.length) return;
        e.preventDefault();
        const at = items.indexOf(document.activeElement as HTMLElement);
        const next = at < 0
          ? (e.key === "ArrowDown" ? 0 : items.length - 1)
          : (at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items[next]?.focus();
      }
    }, true);
    for (const event of ["pointerdown", "focusin"]) {
      document.addEventListener(event, (e) => {
        if (!this.el.hidden && !(e.target as Element).closest?.("dialog.destination") && outside(e.target as Node)) this.close();
      });
    }
    input.addEventListener("input", () => {
      this.#focusAfterLoad = false;
      const m = /^\/model\s+([\s\S]*)$/.exec(input.value);
      if (m) {
        this.#toolbar = false;
        this.#filter = m[1].trim();
        if (this.el.hidden) void this.open(this.#filter);
        else if (this.#studio) this.#studio.filter(this.#filter);
        else this.#draw();
      } else this.close();
    });
  }

  get openState(): boolean {
    return !this.el.hidden;
  }

  /** Enter on a typed filter moves to the result. Only a separate press there can switch the model. */
  focusMatch(filter: string): boolean {
    if (this.el.hidden || this.#toolbar || this.#filter !== filter) return false;
    this.#focusAfterLoad = this.#loading;
    if (!this.#loading) {
      const result = this.el.querySelector<HTMLElement>(".mp-i:not(:disabled,[hidden]), [data-mp-trial]:not(:disabled,[hidden])");
      result?.focus();
    }
    return true;
  }

  close(): void {
    if (this.el.hidden) return;
    this.#studio?.dispose();
    this.#studio = undefined;
    this.el.hidden = true;
    this.#focusAfterLoad = false;
    document.getElementById("choose-model")?.setAttribute("aria-expanded", "false");
    this.#filter = "";
    this.#err = "";
  }

  reset(): void {
    this.close();
    this.#visit++;
    this.#seq++;
    this.#cache = this.#model = undefined;
    this.el.replaceChildren();
  }

  async open(filter = "", toolbar = false): Promise<void> {
    this.#studio?.dispose();
    this.#studio = undefined;
    this.#toolbar = toolbar;
    document.getElementById("choose-model")?.setAttribute("aria-expanded", "true");
    this.#filter = filter.trim();
    this.#err = "";
    this.#model = this.#act.current();
    this.el.hidden = false;
    const seq = ++this.#seq;
    if (!this.#act.connected()) {
      this.#loading = false;
      this.#draw();
      return;
    }
    this.#loading = true;
    if (this.#act.studio && this.#act.activateGraph && this.#act.saveGraph) {
      this.el.replaceChildren();
      const visit = this.#visit;
      const picker = this.#studio = new StudioPicker(this.el, this.#input, this.#act, toolbar, () => this.close(), (next) => {
        // Dismissing the picker doesn't cancel an explicit switch. Leaving this workspace does invalidate its reply.
        if (visit === this.#visit) this.#act.switchedGraph?.(next);
      });
      const supported = await picker.load(this.#filter);
      if (seq !== this.#seq || this.el.hidden) return;
      if (supported) {
        this.#loading = false;
        if (this.#focusAfterLoad && document.activeElement === this.#input) this.focusMatch(this.#filter);
        this.#focusAfterLoad = false;
        return;
      }
      picker.dispose();
      this.#studio = undefined;
    }
    this.#draw();
    try {
      const s = await this.#act.secrets();
      if (seq !== this.#seq || this.el.hidden) return;
      this.#model = s.model;
      const own = s.model && "own" in s.model ? s.model : undefined;
      if (own) {
        const fresh = this.#cache && this.#cache.url === own.own && Date.now() - this.#cache.at < 60_000;
        if (!fresh) {
          const r = await this.#act.lookModel({ url: own.own });
          if (seq !== this.#seq || this.el.hidden) return;
          if (r.refused !== undefined) this.#err = r.refused;
          else {
            this.#cache = {
              url: own.own,
              as: r.as ?? own.as ?? "public",
              models: r.models ?? [],
              wants: r.wants === true,
              at: Date.now(),
            };
          }
        }
      }
    } catch (e) {
      if (seq === this.#seq) this.#err = this.#act.explain(e, false);
    } finally {
      if (seq === this.#seq) {
        this.#loading = false;
        this.#draw();
        if (this.#focusAfterLoad && document.activeElement === this.#input) this.focusMatch(this.#filter);
        this.#focusAfterLoad = false;
      }
    }
  }

  #draw(): void {
    const m = this.#model, own = m && "own" in m ? m : undefined;
    const activeName = own ? (own.name ?? t("Your model")) : m && "trial" in m ? t("Trial model from {provider}", { provider: m.trial.by }) : t("None");
    const cached = own && this.#cache?.url === own.own ? this.#cache : undefined;
    const q = this.#filter.toLowerCase();
    const list = (cached?.models ?? []).filter((x) => !q || x.id.toLowerCase().includes(q));
    const head = `<div class="mp-h"><b>${esc(t("Switch model"))}</b><span class="mp-now">${esc(activeName)}</span><button class="mp-x" type="button" aria-label="${esc(t("Close"))}">${ICON.x}</button></div>`;
    let body = "";
    if (!this.#act.connected()) {
      body = `<p class="mp-note">${esc(t("Io is offline. Try again once it reconnects."))}</p>`;
    } else if (this.#loading && !list.length) {
      body = `<p class="mp-note">${esc(t("Checking models…"))}</p>`;
    } else if (own) {
      if (list.length) {
        body = `<div class="mp-list">${
          list.map((x) => {
            const isCur = x.id === own.name;
            const win = x.window?.toLocaleString(locale);
            return `<button class="mp-i${isCur ? " cur" : ""}" type="button" data-mp="${esc(x.id)}"${isCur || this.#busy ? " disabled" : ""}><span class="mp-id">${esc(x.id)}</span>${win ? `<span class="mp-win" title="${esc(t("Context window"))}">${esc(t("{count} tokens", { count: win }))}</span>` : ""}${isCur ? `<span class="mp-tag">${esc(t("Current"))}</span>` : ""}</button>`;
          }).join("")
        }</div>`;
      } else if (this.#err) {
        body = `<p class="mp-note err">${esc(this.#err)}</p>`;
      } else if (cached?.models.length && q) {
        body = `<p class="mp-note">${esc(t("No model matching “{query}” on {host}.", { query: this.#filter, host: hostOf(own.own) }))}</p>`;
      } else if (cached?.wants) {
        body = `<p class="mp-note">${esc(t("{host} requires an API key to list models. Enter it in Settings.", { host: hostOf(own.own) }))}</p>`;
      } else {
        body = `<p class="mp-note">${esc(t("Using {name} at {host}.", { name: activeName, host: hostOf(own.own) }))}</p>`;
      }
    } else if (m && "trial" in m) {
      body = `<p class="mp-note">${m.trial.ends !== undefined && m.trial.ends <= Date.now() ? t("Your trial has ended. Connect a model in Settings to continue.") : t("To switch models, connect your own model server in Settings.")}</p>`;
    } else {
      body = `<p class="mp-note">${esc(t("No model is set yet. Connect one in Settings."))}</p>`;
    }
    const trialBtn = own && own.lends && (!q || t("Trial model").toLowerCase().includes(q) || "trial model".includes(q) || "welcome".includes(q))
      ? `<button class="mp-act" type="button" data-mp-trial${this.#busy ? " disabled" : ""}>${esc(t("Use trial model"))}</button>`
      : "";
    const foot = `<div class="mp-f">${trialBtn}<button class="mp-act" type="button" data-mp-prefs>${own ? t("Change server or API key…") : t("Connect a model…")}</button></div>`;
    const errLine = this.#err && list.length ? `<p class="mp-note err">${esc(this.#err)}</p>` : "";
    html(this.el, `${head}${body}${errLine}${foot}`);
    this.el.querySelector(".mp-x")?.addEventListener("click", () => (this.close(), this.#input.focus()));
    this.el.querySelector("[data-mp-prefs]")?.addEventListener("click", () => (this.close(), this.#act.openPreferences()));
    if (own && cached) {
      const as = cached.as;
      for (const btn of this.el.querySelectorAll<HTMLElement>(".mp-i[data-mp]:not([disabled])")) {
        const id = btn.dataset.mp!;
        onPress(btn, `mp:${own.own}:${id}`, {
          still: () => this.#act.connected() && !this.#busy,
          stale: () => this.#draw(),
          act: (p) => void this.#switch(p, { url: own.own, name: id, as, ...(own.key === "kept" ? { kept: true } : {}) }, t("Selected {id}.", { id })),
        });
      }
    }
    const tb = this.el.querySelector<HTMLElement>("[data-mp-trial]:not([disabled])");
    if (tb) {
      onPress(tb, "mp:trial", {
        still: () => this.#act.connected() && !this.#busy,
        stale: () => this.#draw(),
        act: (p) => void this.#switch(p, { trial: true }, t("Trial model selected.")),
      });
    }
  }

  async #switch(p: Press, q: ModelPress, okMsg: string): Promise<void> {
    const draft = this.#input.value, toolbar = this.#toolbar;
    this.#busy = true;
    this.#err = "";
    this.#draw();
    try {
      const r = await this.#act.model(p, q, this.#model?.set?.n ?? 0);
      if (r.refused !== undefined) {
        this.#err = r.refused.replace(/\s+/g, " ").trim().slice(0, 300);
        return;
      }
      if (!toolbar && draft === this.#input.value && /^\/model(?:\s|$)/.test(draft.trim())) {
        this.#input.value = "";
        this.#input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      this.close();
      this.#act.onSwitched();
      const msg = `${okMsg} ${t("{name} will restart with this model after the current task.", { name: S.name })}`;
      this.#act.note(msg);
      setTimeout(() => {
        const n = document.getElementById("c-note");
        if (n?.textContent === msg) this.#act.note("");
      }, 4500);
      this.#input.focus();
    } catch (e) {
      this.#err = this.#act.explain(e, true);
    } finally {
      this.#busy = false;
      if (!this.el.hidden) this.#draw();
    }
  }
}
