// The conversation: what was said before you came back sits above a finely torn line; the room below it is empty
// until something new happens. Your words on the right, Cora's on the left. The work that led to a reply
// lives inside its bubble, at every width. What needs you is a card in the
// conversation: a script to run on your computer, with exactly what it will run.
//
// A card's buttons sign things. So a card shows the script whole and as it is, every character that is not plain text
// marked, with what else the signature covers in fields of their own (Io's words outside the boxes, the request's
// inside); nothing on it can be pushed out of sight by its own content (app.css); and its buttons are controls
// (press.ts) made for the request they were drawn for, which take their facts from the verified logs.
import { composing } from "./ime.ts";
import { sensitive } from "./sensitive.ts";
import { locale, t } from "./i18n.ts";
import { UNSEEN } from "../../src/core/bytes.ts";
import { HASH } from "../../src/core/keys.ts";
import { APPROVAL_MINUTES, type Ask, GRANT_MINUTES, type Request } from "../../src/core/log.ts";
import { askCard } from "./asks.ts";
import { said as command } from "./commands.ts";
import { browserCommandIn } from "./connect.ts";
import { reviewing } from "./find.ts";
import { fileIcon, ICON } from "./icons.ts";
import { type CardState, type Conversation, type DeviceNote, type Item, type Line, type Logs, opens, stateOf, type Step, summary, type Turn, type Win, windowOf, windows, working } from "./model.ts";
import { $, el, html, readingArea, reduced, S, shown } from "./page.ts";
import { onPress, type Press } from "./press.ts";
import { esc, hhmm, md, when } from "./text.ts";
export { hhmm };

export interface ChatActions {
  openFile(path: string): void;
  decide(p: Press, hash: string, run: boolean, minutes?: number): Promise<unknown>;
  revoke(p: Press, request: string): Promise<unknown>;
  stop(request: string): Promise<unknown>;
  stopHelper?(agent: string): void;
  /** What was picked among a question's options, question by question. */
  answer(question: string, picked: number[][]): Promise<unknown>;
  /** A secret typed for a request: sealed for the computer's door, and handed over. */
  giveSecret(p: Press, request: string, value: string): Promise<unknown>;
  /** The press on the agent's card for the box's model (SPEC `18): this device signs for what the card asks. */
  useModel(p: Press, ask: string): Promise<unknown>;
  preferences(): void; // open Settings (the list of devices is there)
  device(id: string): void; // Settings, at that device's line with its details open
  model(): void; // where Cora's model is switched (a failure that a model of one's own fixes)
  retryTurn(text: string): void; // resend a prompt whose turn failed
  explain(e: unknown, signed: boolean, until?: string): string;
}

/** The moment a card is drawn in: the logs as verified, the door's time, how far the door has confirmed, and whether a press can go anywhere. */
export interface Now {
  logs: Logs;
  now: number;
  confirmed: number;
  live: boolean;
}

/** How long a request a window covers may wait for the computer before its card offers the decision again. */
const LATE_MS = 10_000;

interface Piece {
  k: string; // which part of the turn it is: the same key keeps the same node
  html: string;
  wire?: (node: HTMLElement) => void;
}

// Adjacent joins by this browser and one other device share a notice. Keep every other device's
// Review action independent. A conversation entry, departure or day boundary ends the pair.
type TimelineItem = Exclude<Item, { kind: "device" }> | { kind: "device"; note: DeviceNote; next?: DeviceNote };

function timeline(items: Item[]): TimelineItem[] {
  const rows: TimelineItem[] = [];
  for (const item of items) {
    const prev = rows.at(-1);
    if (item.kind === "device" && item.note.what === "joined" &&
      prev?.kind === "device" && prev.note.what === "joined" && !prev.next &&
      (prev.note.id === S.me) !== (item.note.id === S.me) &&
      new Date(prev.note.at).toDateString() === new Date(item.note.at).toDateString()) {
      rows[rows.length - 1] = { ...prev, next: item.note };
    } else rows.push(item);
  }
  return rows;
}

export class ChatView {
  readonly scroller = $("scroller");
  readonly history = $("history");
  readonly now = $("now");
  readonly room = $("room");
  readonly tear = $("tear");
  readonly column = $("column");
  readonly outbox = el(`<div class="outbox"></div>`); // what this browser is saying and the records do not have yet
  readonly below = el(`<button class="below" id="below" type="button" hidden aria-label="${esc(t("Jump to latest"))}" title="${esc(t("Jump to latest"))}">${ICON.up}</button>`);
  #stuck = true; // the person is at the end of the conversation, and it follows what comes there (see #scrolled)
  #glide = 0; // since when a scroll of the page's own is under way (0: none): what it moves is not the person's doing
  #holding = false; // the person holds the conversation's scrollbar
  #pressing = false; // a button is down on the answer being written (the person may be selecting in it)
  #lastTop = 0;
  #writing = { at: 0, cost: 0, timer: 0 }; // when the answer being written was last drawn, what that took, a later draw
  #liveDrawn = new WeakMap<Element, string>(); // what the answer being written was last drawn from
  #outboxDrawn = "";
  #snug = false; // the whole conversation fitted the window when it was last drawn whole (see sizeRoom)
  #reveal?: AbortController;
  #place?: () => void; // the conversation was drawn whole and is not yet put where it belongs (see renderAll)
  #els = new Map<number, HTMLElement>();
  #drawn = new WeakMap<Element, string>(); // what each piece was drawn from: the same text keeps the same node
  #split = -1; // turns before this one sit above the line (set once, at the first open)
  #conv: () => Conversation;
  #at: () => Now | undefined;
  #act: ChatActions;
  #ticked = new Set<string>(); // cards whose "don't ask again" a person ticked (theirs to set, by a press)
  #errors = new Map<string, string>(); // what came of a decision that did not go through
  #sent = new Set<string>(); // decisions on their way
  #allowed = new Map<string, number>(); // since when a card has shown "allowed, waiting"
  #picks = new Map<string, number[][]>(); // what is picked on a question's card and not sent yet
  #pointer?: { x: number; y: number }; // where a mouse rests, if there is one

  constructor(conv: () => Conversation, at: () => Now | undefined, act: ChatActions) {
    this.#conv = conv;
    this.#at = at;
    this.#act = act;
    $("chat").addEventListener("click", (e) => {
      const summary = (e.target as HTMLElement).closest(".ask details > summary");
      if (summary) {
        const details = summary.parentElement as HTMLDetailsElement;
        requestAnimationFrame(() => {
          if (!details.isConnected) return;
          this.sizeRoom();
          if (details.open) this.#bring(details.parentElement?.matches(".ask") ? details.parentElement : details, summary);
          this.#more();
        });
        return;
      }
      const stop = (e.target as HTMLElement).closest<HTMLElement>("[data-stop-agent]");
      if (stop) return void (e.isTrusted && stop.dataset.stopAgent && act.stopHelper?.(stop.dataset.stopAgent));
      const t = (e.target as HTMLElement).closest<HTMLElement>(".work-more,[data-file],.b-copy");
      if (!t) return;
      if (t.matches(".b-copy")) return void copyText(t);
      if (t.matches(".work-more")) {
        // (the work opened under the last answer is brought above the composer, its line kept in view)
        const open = t.getAttribute("aria-expanded") !== "true";
        t.setAttribute("aria-expanded", String(open));
        this.sizeRoom();
        if (open) this.#bring(t.closest(".b") ?? t, t);
        this.#more();
        return;
      }
      if (t.dataset.file) act.openFile(t.dataset.file);
    });
    addEventListener("pointermove", (e) => this.#pointer = e.pointerType === "mouse" ? { x: e.clientX, y: e.clientY } : undefined, { passive: true });
    addEventListener("resize", () => {
      if (this.#stuck && !this.#holds()) this.toEnd();
    }, { passive: true });
    this.now.after(this.outbox);
    $("dock").prepend(this.below);
    this.below.addEventListener("click", () => this.follow(true));
    // Whether the conversation follows what comes at its end is the person's to say, by where they put it: never
    // the page's. Their wheel, finger or keys taking it up let it go at once (before the next frame of an answer can
    // take it back down); their scrolling it to the end takes it up again.
    const s = this.scroller;
    s.addEventListener("scroll", () => this.#scrolled(), { passive: true });
    s.addEventListener("scrollend", () => {
      const glide = this.#gliding();
      this.#glide = 0;
      this.#scrolled();
      if (glide) this.follow(); // more text may have arrived while we were gliding to the previous end
    });
    s.addEventListener("wheel", (e) => e.deltaY < 0 && this.#away(), { passive: true });
    let y0 = 0;
    s.addEventListener("touchstart", (e) => y0 = e.touches[0]?.clientY ?? 0, { passive: true });
    s.addEventListener("touchmove", (e) => (e.touches[0]?.clientY ?? 0) > y0 + 3 && this.#away(), { passive: true });
    s.addEventListener("keydown", (e) => ["PageUp", "ArrowUp", "Home"].includes(e.key) && this.#away());
    s.addEventListener("pointerdown", (e) => {
      this.#holding = e.target === s; // (its scrollbar)
      this.#pressing = !!(e.target as HTMLElement).closest?.(".live");
    });
    const release = () => {
      this.#holding = false;
      if (this.#pressing) (this.#pressing = false, this.live());
    };
    addEventListener("pointerup", release, true);
    addEventListener("pointercancel", release, true);
    // What the keyboard goes to is shown clear of the composer, which lies over the conversation's end. Only for the
    // keyboard: a pointer's press moves nothing (what is pressed stays where it was pressed, or the press is none).
    this.scroller.addEventListener("focusin", (e) => {
      const t = e.target as HTMLElement;
      if (!t.matches?.(":focus-visible") || t.matches(".turn.revealed")) return;
      const above = t.getBoundingClientRect().top - this.#header();
      const under = t.getBoundingClientRect().bottom + 12 - $("dock").getBoundingClientRect().top;
      if (under > 0) this.scroller.scrollTop += under;
      else if (above < 0) this.scroller.scrollTop += above;
    });
    // (and what a script printed stays at its end, where the lines that matter are, when the window changes its width)
    addEventListener("resize", () => {
      this.drawTear();
      this.sizeRoom();
      for (const o of this.column.querySelectorAll<HTMLElement>(".out")) o.scrollTop = o.scrollHeight;
    });
    if (typeof ResizeObserver === "function") new ResizeObserver(() => this.drawTear()).observe(this.tear);
  }

  /**
   * The whole picture. `read`: the conversation was just read from the box; the first time that happens decides where
   * the line between then and now falls (quiet when nothing happened for half an hour: the past above the line).
   */
  renderAll(read = false): void {
    this.#ticked.clear();
    const conv = this.#conv(), first = read && this.#split < 0;
    const at = this.scroller.scrollTop, bottom = this.scroller.scrollHeight - at - this.scroller.clientHeight < 80;
    if (!conv.turns.length && !read) this.#split = -1; // (nothing of a box is on the page: the next one read is a first visit)
    // (a conversation in which nothing was said yet, only who joined, has no past to tear off)
    const said = conv.turns.some((t) => t.you || t.steps.length || t.items.some((i) => i.kind !== "device"));
    // A live history reset may replace the fold with a shorter conversation.
    if (this.#split > conv.turns.length) this.#split = 0;
    if (first) this.#split = said && Date.now() - conv.last.at > 30 * 60_000 ? conv.turns.length : 0;
    // A reconnect can interrupt someone reading a request. Remember only which explanations were open.
    const expanded = new Set([...this.column.querySelectorAll<HTMLElement>(".ask:has(> details[open])")].map((c) => c.dataset.k));
    html(this.history, "");
    html(this.now, "");
    this.#els.clear();
    this.#errors.clear(); // (what a press came to before this connection is no longer what stands)
    for (const t of conv.turns) this.#draw(t);
    if (expanded.size) {
      for (const detail of this.column.querySelectorAll<HTMLDetailsElement>(".ask > details")) {
        if (expanded.has(detail.parentElement?.dataset.k)) detail.open = true;
      }
    }
    const quiet = this.#split > 0;
    this.tear.hidden = !quiet;
    if (quiet) this.tear.querySelector("span")!.textContent = when(conv.turns[this.#split - 1].last.at);
    this.drawTear();
    this.#snug = this.column.offsetHeight - this.room.offsetHeight <= this.scroller.clientHeight;
    this.sizeRoom();
    // Where the conversation is put once it is drawn whole: a frame later, when what was drawn has its size; or at
    // once, before anything that comes after moves it (a turn that arrives in that frame is followed from where the
    // conversation was put, and is not taken back to there afterwards).
    const place = this.#place = () => {
      if (this.#place !== place) return;
      this.#place = undefined;
      // the first time: at the line, or at the end; after that, where the person was (a reconnect is not a new visit)
      const s = this.scroller;
      s.scrollTop = first ? (quiet ? Math.max(0, this.tear.offsetTop - s.clientHeight * 0.36) : s.scrollHeight) : bottom && !reviewing ? s.scrollHeight : at;
      this.#lastTop = s.scrollTop;
      this.#stuck = s.scrollHeight - s.scrollTop - s.clientHeight <= 24;
      this.#more();
    };
    requestAnimationFrame(place);
  }

  /** Brings one turn up to date, piece by piece: what did not change keeps its node. */
  update(t: Turn, follow = true, writing = false): void {
    this.#place?.();
    const fresh = !this.#els.has(t.n);
    this.#draw(t);
    this.sizeRoom();
    if (follow) this.follow(false, writing);
    else this.#more();
    // (your own words from here were on screen already, on their way: they do not come in again)
    if (fresh && follow && !(t.you?.by.kind === "you" && t.you.by.device === S.me)) this.#els.get(t.n)?.classList.add("fresh");
  }

  /**
   * What this browser is saying and the records do not have yet: at the end, as it will be shown, marked as on its
   * way (`slow`: and said to be, once it takes a while).
   */
  pending(list: { text: string; slow?: boolean }[]): void {
    const markup = list.map((m) => {
      const c = command(m.text);
      return `<div class="turn">${c ? chip(c, "sending") : `<div class="b me sending">${typed(m.text)}${m.slow ? `<span class="on-way">${esc(t("Sending…"))}</span>` : ""}</div>`}</div>`;
    }).join("");
    if (markup === this.#outboxDrawn) return;
    const more = list.length > this.outbox.children.length;
    this.#outboxDrawn = markup;
    html(this.outbox, markup);
    this.sizeRoom();
    this.follow(more);
  }

  /**
   * Every card that may still change, again: a window opened or closed, the door confirmed something, or time passed.
   * `all`: every turn (who is in changed: a line that offers to remove a device no longer does).
   */
  tick(all = false): void {
    const at = this.#at(), conv = this.#conv();
    if (!at) return;
    const end = this.outbox.offsetTop;
    for (const t of all ? conv.turns : conv.unsettled(at.logs.roster)) this.#draw(t);
    this.sizeRoom();
    // Time alone can make a card grow, e.g. when a waiting script offers a manual decision.
    if (end !== this.outbox.offsetTop) this.follow();
  }

  /** Search navigates to a turn without activating anything inside it. */
  reveal(n: number): void {
    const turn = this.#els.get(n);
    if (!turn?.isConnected) return;
    this.#place?.();
    this.#away();
    this.#reveal?.abort();
    const jump = this.#reveal = new AbortController(), { signal } = jump;
    // Materialize an older turn before measuring it. Focusing its container
    // leaves buttons in a decision untouched, even for keyboard navigation.
    turn.classList.add("revealed");
    turn.tabIndex = -1;
    turn.focus({ preventScroll: true });
    const offset = () => turn.getBoundingClientRect().top - readingArea().top - 8;
    this.scroller.scrollBy({ top: offset(), behavior: reduced ? "auto" : "smooth" });
    // Nearby deferred replies may change height as the destination comes
    // into view. Correct once after layout, unless the reader took over.
    const settle = () => requestAnimationFrame(() => requestAnimationFrame(() => {
      if (signal.aborted || document.activeElement !== turn) return;
      const delta = offset();
      if (Math.abs(delta) > 1) this.scroller.scrollTop += delta;
    }));
    if (reduced) settle();
    else this.scroller.addEventListener("scrollend", settle, { once: true, signal });
    const cancel = () => jump.abort();
    for (const event of ["wheel", "pointerdown", "keydown"]) this.scroller.addEventListener(event, cancel, { signal, passive: true });
    const timer = setTimeout(cancel, 1600);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      turn.classList.remove("revealed");
      this.#reveal = undefined;
    });
  }

  #draw(t: Turn): void {
    let node = this.#els.get(t.n);
    if (!node) {
      node = el(`<div class="turn"></div>`);
      (t.n < this.#split ? this.history : this.now).append(node);
      this.#els.set(t.n, node);
    }
    const { you, pieces } = this.#turn(t, t === this.#conv().answering());
    this.#patch(node, [...(you ? [{ k: "you", html: you }] : []), ...(pieces.length ? [{ k: "cora", html: '<div class="cora-turn"></div>' }] : [])]);
    const cora = node.querySelector<HTMLElement>(":scope > .cora-turn");
    if (cora) {
      // The live bubble can become a stored reply while its actions are open.
      const expanded = cora.querySelectorAll<HTMLElement>('.work-more[aria-expanded="true"]');
      this.#patch(cora, pieces);
      for (const button of expanded) {
        if (!cora.contains(button)) cora.querySelector(`[data-first-step="${button.dataset.firstStep}"]`)?.setAttribute("aria-expanded", "true");
      }
      this.#say(cora);
    }
  }

  /** The live part of the turn the lead is answering: what it is writing, or that it works. Nothing else is redrawn. */
  live(): void {
    const t = this.#conv().answering();
    if (t) this.update(t, true, true);
  }

  /**
   * What the lead is writing right now, drawn as it will be stored (the same markdown, the same markup), in place:
   * the bubble is the same node while it grows, and of what is in it only the blocks that changed are made again,
   * which is the last one or two as the text grows. Held while the person selects in it, so that what they select
   * stays as it is (the rest comes when they let go); and drawn less often when drawing takes long (a long answer).
   */
  #say(cora: HTMLElement): void {
    const say = cora.querySelector<HTMLElement>(":scope > .live > .say"), text = S.live.get("lead") ?? "";
    if (!say || !/\S/.test(text)) return;
    const sel = getSelection();
    if (this.#pressing || (sel && !sel.isCollapsed && sel.rangeCount && say.contains(sel.getRangeAt(0).commonAncestorContainer))) return;
    const w = this.#writing, wait = w.at + w.cost * 4 - performance.now();
    if (wait > 0) return void (w.timer ||= setTimeout(() => (w.timer = 0, this.live()), wait));
    const t0 = performance.now(), markup = md(text);
    if (this.#liveDrawn.get(say) !== markup) {
      this.#liveDrawn.set(say, markup);
      const t = document.createElement("template");
      html(t, markup);
      const fresh = [...t.content.childNodes], old = [...say.childNodes];
      let i = 0;
      while (i < old.length && i < fresh.length && old[i].isEqualNode(fresh[i])) i++;
      for (const n of old.slice(i)) n.remove();
      say.append(...fresh.slice(i));
    }
    w.at = performance.now();
    w.cost = w.at - t0;
  }

  /**
   * Makes `parent` hold these pieces, in this order. A piece whose text is what its node was drawn from keeps that
   * very node, in place; only what changed is made again (and keeps the focus, if it had it).
   */
  #patch(parent: HTMLElement, want: Piece[]): void {
    const have = new Map<string, HTMLElement>();
    for (const c of [...parent.children] as HTMLElement[]) have.set(c.dataset.k ?? "", c);
    let at = parent.firstElementChild;
    for (const w of want) {
      const old = have.get(w.k);
      have.delete(w.k);
      if (old && this.#drawn.get(old) === w.html) {
        if (old !== at) parent.insertBefore(old, at);
        else at = at.nextElementSibling;
        continue;
      }
      // (the one piece that holds other pieces is made once and kept)
      if (old && w.k === "cora") {
        at = old === at ? at.nextElementSibling : at;
        continue;
      }
      const node = el(w.html);
      node.dataset.k = w.k;
      this.#drawn.set(node, w.html);
      w.wire?.(node);
      if (old) {
        const had = old.contains(document.activeElement), held = had ? (document.activeElement as HTMLElement).dataset.press : undefined;
        const toggle = had ? old.querySelector(".work-more:focus") : null;
        // Pressing a choice or changing connection state must not close an explanation being read.
        if (old.matches(".ask")) {
          for (const type of [".ask-d", ".ask-odd"]) {
            const detail = node.querySelector<HTMLDetailsElement>(type);
            if (detail && old.querySelector(type + "[open]")) detail.open = true;
          }
        }
        if (old === at) at = at.nextElementSibling;
        old.replaceWith(node);
        // (the keyboard stays where it was: on the same control while there is one, or else on the card itself, so
        // that the next Tab goes on from there and not from the top of the page)
        const same = toggle ? node.querySelector<HTMLElement>(".work-more")
          : held && node.querySelector<HTMLElement>(`[data-press="${held}"]:not([disabled])`);
        if (same) same.focus();
        else if (had && node.matches(".ask")) (node.tabIndex = -1, node.focus({ preventScroll: true }));
      } else parent.insertBefore(node, at);
    }
    for (const gone of have.values()) gone.remove();
  }

  /** A card's controls: each is made for this request, here, and takes its facts from the verified logs when pressed. */
  #wire(node: HTMLElement, req: Request): void {
    const h = req.hash, card = () => this.refresh(h);
    const state = () => {
      const at = this.#at();
      return at?.live ? stateOf(req, at.logs, at.now).kind : undefined;
    };
    const rendered = state();
    const scope = () => state() === "ask" && this.#ticked.has(h) ? GRANT_MINUTES[req.sudo ? "sudo" : "you"] : undefined;
    const minutes = scope();
    const open = () => rendered === state() && (rendered === "ask" || rendered === "allowed") && minutes === scope();
    const on = (press: string, o: { still: () => boolean; act: (p: Press) => void }) => {
      const b = node.querySelector<HTMLElement>(`[data-press="${press}"]`);
      if (b) onPress(b, JSON.stringify([press, h, rendered, req.sudo, minutes]), { ...o, stale: card });
    };
    const decide = (run: boolean) => (p: Press) => {
      if (!open()) return card();
      const grant = run && state() === "ask" ? scope() : undefined;
      this.#ticked.delete(h);
      void this.#send(req, `decide:${h}`, true, () => this.#act.decide(p, h, run, grant));
    };
    on("run", { still: open, act: decide(true) });
    on("no", { still: open, act: decide(false) });
    on("tick", { still: () => rendered === "ask" && open(), act: () => (this.#ticked.has(h) ? this.#ticked.delete(h) : this.#ticked.add(h), card()) });
    // (stopping signs nothing and errs on the safe side: a plain press, also while the conversation moves)
    node.querySelector('[data-stop]')?.addEventListener("click", (e) => e.isTrusted && state() === "running" && void this.#send(req, `stop:${h}`, false, () => this.#act.stop(h)));
    on("revoke", {
      still: () => {
        const at = this.#at(), d = at?.logs.roster.decisions.get(h);
        return !!at?.live && !!d && windowOf(d, at.logs, at.now, at.confirmed)?.state === "open";
      },
      act: (p) => void this.#send(req, `revoke:${h}`, true, () => this.#act.revoke(p, h)),
    });
  }

  /**
   * The controls of a question and of a secret. Neither signs; each is still a press on a control that has been at
   * rest (press.ts), so that a card which has only just appeared, or moved, takes no press meant for something else.
   * A secret's value is read from its field when Save is pressed and the field is emptied at once: from there it is
   * in the seal, or nowhere.
   */
  #wireAsk(node: HTMLElement, a: Ask): void {
    const h = a.hash, card = () => this.refresh(h), open = () => !!this.#at()?.live && !a.end, qs = a.questions ?? [];
    // A long card can put the missing question several screens above Send. Navigation never picks an answer.
    const jump = node.querySelector<HTMLButtonElement>(".q-or button");
    jump?.addEventListener("click", () => {
      const group = node.querySelector(`#${jump.getAttribute("aria-controls")}`)?.closest(".q");
      const first = group?.querySelector<HTMLButtonElement>("button.q-o:enabled");
      if (!group || !first) return;
      first.focus({ preventScroll: true });
      const { top, bottom } = readingArea();
      const box = group.getBoundingClientRect();
      if (box.top < top || box.bottom > bottom) {
        const option = first.getBoundingClientRect();
        this.scroller.scrollTop += Math.max(box.top - top, Math.min(option.top - top, option.bottom - bottom));
      }
    });
    // Arrow keys only move focus. A selection still needs a distinct, intentional press.
    for (const group of node.querySelectorAll<HTMLElement>(".q-os")) {
      const choices = [...group.querySelectorAll<HTMLButtonElement>("button.q-o")];
      group.addEventListener("keydown", (e) => {
        if (composing(e) || e.altKey || e.metaKey || e.ctrlKey || !choices.length) return;
        const i = choices.indexOf(document.activeElement as HTMLButtonElement);
        if (i === -1) return;
        const next = e.key === "ArrowDown" || e.key === "ArrowRight" ? i + 1
          : e.key === "ArrowUp" || e.key === "ArrowLeft" ? i - 1
          : e.key === "Home" ? 0 : e.key === "End" ? choices.length - 1 : undefined;
        if (next === undefined) return;
        e.preventDefault();
        choices[(next + choices.length) % choices.length].focus();
      });
    }
    const on = (b: HTMLElement | null, press: string, act: (p: Press) => void) => b && onPress(b, `${press}:${h}`, { still: open, stale: card, act });
    const answer = (picked: number[][]) => void this.#send(a, `answer:${h}`, false, () => this.#act.answer(h, picked));
    on(node.querySelector<HTMLElement>('[data-press="close"]'), "close", () => void this.#send(a, `stop:${h}`, false, () => this.#act.stop(h)));
    for (const b of node.querySelectorAll<HTMLElement>('[data-press^="pick:"]')) {
      const [, i, j] = b.dataset.press!.split(":").map(Number);
      on(b, b.dataset.press!, () => {
        if (qs.length === 1 && !qs[0].multiple) return answer([[j]]);
        const picks = this.#picks.get(h) ?? qs.map(() => []);
        // (one of them, unless the question takes more: picking another lets go of the first)
        picks[i] = !qs[i].multiple ? [j] : picks[i].includes(j) ? picks[i].filter((x) => x !== j) : [...picks[i], j].sort((x, y) => x - y);
        this.#picks.set(h, picks);
        card();
      });
    }
    on(node.querySelector<HTMLElement>('[data-press="send"]'), "send", () => {
      const picks = this.#picks.get(h);
      if (picks?.length === qs.length && picks.every((p) => p.length)) answer(picks);
    });
    on(node.querySelector<HTMLElement>('[data-press="use"]'), "use", (p) => void this.#send(a, `model:${h}`, true, () => this.#act.useModel(p, h)));
    const field = node.querySelector<HTMLInputElement | HTMLTextAreaElement>(".sec"), save = node.querySelector<HTMLElement>('[data-press="save"]');
    if (!field || !save) return;
    node.querySelector("form.sec-form")?.addEventListener("submit", (e) => e.preventDefault());
    // (Enter in a one-line field leads to Save: the field itself sends nothing)
    field.addEventListener("keydown", (e) => !composing(e as KeyboardEvent) && (e as KeyboardEvent).key === "Enter" && field.tagName === "INPUT" && (e.preventDefault(), save.focus()));
    // (a box that grows with the lines typed into it keeps Save above the composer, which lies over the conversation's end)
    field.addEventListener("input", () => {
      const under = save.getBoundingClientRect().bottom + 12 - $("dock").getBoundingClientRect().top;
      if (under > 0) this.scroller.scrollTop += under;
    });
    on(save, "save", (p) => {
      if (!field.reportValidity()) return;
      const value = field.value;
      const why = sensitive(value);
      if (why) {
        field.setCustomValidity(why);
        field.reportValidity();
        field.setCustomValidity("");
        return;
      }
      field.value = "";
      void this.#send(a, `secret:${h}`, true, () => this.#act.giveSecret(p, h, value));
    });
  }

  /** The node of a request's card again (a decision went out, or did not go through, or its tick changed). */
  refresh(hash: string): void {
    const t = this.#conv().cards.get(hash);
    if (t) this.update(t, false);
  }

  /** Sends what a control asked for, once; what comes of it if it does not go through is shown on the card, with the buttons back. */
  async #send(req: { hash: string }, what: string, signed: boolean, go: () => Promise<unknown>): Promise<void> {
    if (this.#sent.has(what)) return;
    this.#sent.add(what);
    this.#errors.delete(req.hash);
    this.refresh(req.hash);
    try {
      await go();
    } catch (e) {
      // (a yes that went out and was not confirmed is good at the door for a quarter of an hour: said, with until when)
      const until = what.startsWith("decide:") ? hhmm(Date.now() + APPROVAL_MINUTES * 60_000) : undefined;
      this.#errors.set(req.hash, this.#act.explain(e, signed, until));
    }
    this.#sent.delete(what);
    this.refresh(req.hash);
    // The model review disabled and replaced its opener. Restore it on
    // cancellation only while focus is still on this exact request.
    if (what.startsWith("model:") && this.#errors.has(req.hash)) {
      const held = document.activeElement;
      if (held instanceof HTMLElement && held.dataset.k === `ask:${req.hash}`) {
        held.querySelector<HTMLButtonElement>('[data-press="use"]:enabled')?.focus({ preventScroll: true });
      }
    }
  }

  #header(): number {
    return $("chat").getBoundingClientRect().top + (parseFloat($("chat").style.getPropertyValue("--clear")) || 72) + 8;
  }

  /**
   * Follows the conversation down while the person is at its end (`sure`: they just said something, or asked to go
   * there). Not while something on screen waits for a press that signs: a request that is undecided and in view, or
   * a control under a resting mouse or with the keyboard's focus. Nothing the page does by itself takes those from
   * where they are. What it does not follow it says, quietly: there is more below.
   */
  follow(sure = false, writing = false): void {
    const s = this.scroller, to = s.scrollHeight - s.clientHeight;
    if (sure) this.#stuck = true;
    else if (!this.#stuck || this.#holding || this.#holds(writing)) return this.#more();
    this.below.hidden = true;
    // (an answer that grows by a line is followed as it grows; something new, or a way down, glides there, and a
    // glide under way is let finish: what came meanwhile is followed from where it ends)
    if (to - s.scrollTop <= 1 || (this.#gliding() && !sure)) return;
    const glide = !reduced && (sure || to - s.scrollTop > 120);
    if (glide) this.#glide = performance.now();
    s.scrollTo({ top: to, behavior: glide ? "smooth" : "auto" });
  }

  /** Whether a glide of the page's own is under way (one that never said it ended is over after a while). */
  #gliding(): boolean {
    return !!this.#glide && performance.now() - this.#glide < 1500;
  }

  /** The person moved the conversation: what is theirs is where it is now, and the page's own scroll gives way. */
  #scrolled(): void {
    const s = this.scroller, top = s.scrollTop, end = s.scrollHeight - top - s.clientHeight, up = top < this.#lastTop - 0.5;
    this.#lastTop = top;
    // (the page's own glide only ever goes down: a move up while it glides is the person's, and ends it)
    if (this.#gliding() && end > 2 && !up) return;
    this.#glide = 0;
    // (at the end it follows; taken up from there it does not, however little; taken back down near it, it does)
    if (end <= 2 || (!up && end <= 24)) this.#stuck = true;
    else if (up) this.#stuck = false;
    this.#more();
  }

  #away(): void {
    this.#glide = 0;
    this.#stuck = false;
  }

  /** There is more below than shows: a quiet way down, above the composer. */
  #more(): void {
    this.below.hidden = this.outbox.getBoundingClientRect().bottom <= $("dock").getBoundingClientRect().top + 8;
  }

  /** Brings the end of `what` above the composer, as far as that keeps `keep` (what was pressed) in the window. */
  #bring(what: Element, keep: Element): void {
    const under = what.getBoundingClientRect().bottom + 12 - $("dock").getBoundingClientRect().top;
    const room = keep.getBoundingClientRect().top - this.#header();
    const by = Math.min(under, room);
    if (by > 0) this.scroller.scrollBy({ top: by, behavior: reduced ? "auto" : "smooth" });
  }

  /** What a script printed shows its end, where how it went is said; the rest is above it in its own box. */
  #ends(node: HTMLElement): void {
    requestAnimationFrame(() => {
      for (const o of node.querySelectorAll<HTMLElement>(".out")) o.scrollTop = o.scrollHeight;
    });
  }

  /** Clipboard access can be refused. Select the same text then, so the person can still copy it. */
  /** Each block of code gets a copy button, workspace paths become clickable, and each reply gets a subtle copy button. */
  #copies(node: HTMLElement): void {
    codeButtons(node.querySelectorAll<HTMLPreElement>(".say pre"));
    for (const code of node.querySelectorAll<HTMLElement>(".say code")) {
      if (code.closest("pre") || code.closest("a")) continue;
      const raw = (code.textContent ?? "").trim();
      // Inline code delimits the path. A folder name may contain spaces or punctuation.
      if (!/^\/(?:work|shared)(?:\/[^\r\n]*)?$/.test(raw) || raw.split("/").includes("..")) continue;
      // Shorten local file references in prose. Keep the literal address in the text for copy and find.
      const btn = el(`<button class="path-link" type="button" data-file="${esc(raw)}" title="${esc(t("Open {path}", { path: raw }))}"></button>`);
      const file = /^\/work\/(.+\/)?([^/]+\.\w+)$/.exec(raw);
      if (file) {
        btn.append(el(fileIcon(raw)), el('<span class="path-root">/work/</span>'));
        if (file[1]) btn.append(el(`<span class="path-dir">${esc(file[1])}</span>`));
        btn.append(file[2]);
      } else btn.textContent = raw;
      code.replaceWith(btn);
    }
    const bubble = node.classList.contains("b") ? node : node.querySelector<HTMLElement>(".b.cora");
    if (bubble && !bubble.querySelector(".b-copy")) {
      bubble.append(el(`<button class="b-copy" type="button" aria-label="${esc(t("Copy reply"))}" title="${esc(t("Copy reply"))}">${ICON.copy}</button>`));
    }
  }

  #holds(writing = false): boolean {
    if (reviewing) return true;
    const p = this.#pointer, f = document.activeElement as HTMLElement | null;
    if ((p && document.elementFromPoint(p.x, p.y)?.closest("[data-press]")) || (f?.dataset.press && this.scroller.contains(f))) return true;
    // (in view: where it can be pressed, between the top of the conversation and the composer that lies over its end.
    // Its whole card, the tick under its buttons too: a card that the composer cuts off is not held where it is, it
    // is followed until all of it shows)
    const top = this.scroller.getBoundingClientRect().top, bottom = $("dock").getBoundingClientRect().top;
    // (and, against what is being written, a card that has the keyboard because its control went, Run pressed: the next
    // press is on it, Stop or End now, and the answer growing under it does not take it from where the person left it)
    const card = f?.matches(".ask") && this.scroller.contains(f) ? f.getBoundingClientRect() : undefined;
    if (writing && card && card.bottom > top && card.top < bottom) return true;
    return [...this.scroller.querySelectorAll<HTMLElement>('[data-press="run"]:enabled,[data-press="save"]:enabled,[data-press="use"]:enabled,[data-press^="pick:"]:enabled')].some((b) => {
      const r = b.getBoundingClientRect(), card = b.closest(".ask")?.getBoundingClientRect() ?? r;
      return r.top >= top && card.bottom <= bottom;
    });
  }

  /** To the end of the conversation (the person sent something: that is where it shows). */
  toEnd(): void {
    this.#place?.();
    this.#snug = false;
    this.sizeRoom();
    requestAnimationFrame(() => this.follow(true));
  }

  /**
   * The room under what is new: enough that a new turn can begin high in the window. A conversation that fitted the
   * window when it was drawn does not scroll for the sake of that room (it is given no more than fills the window),
   * and keeps to that while it grows, so that nothing jumps under the person's eyes; when they say something, the new
   * turn takes its place with its room, as always.
   */
  sizeRoom(): void {
    const want = Math.max(0, this.scroller.clientHeight * 0.62 - this.now.offsetHeight - this.outbox.offsetHeight);
    const fit = this.scroller.clientHeight - (this.column.offsetHeight - this.room.offsetHeight);
    this.room.style.height = `${this.#snug ? Math.max(0, Math.min(want, fit)) : want}px`;
  }

  /** The line between then and now: fine teeth, torn, in two halves with the time between them. */
  drawTear(): void {
    const W = Math.round(this.tear.clientWidth), label = this.tear.querySelector("span");
    if (!W) return;
    const gap = Math.round((label?.offsetWidth || 120) + 20);
    const teeth = (a: number, b: number) => {
      let d = `M${a} 8`, up = true;
      for (let x = a + 3; x <= b; x += 3) (d += ` L${x} ${up ? 5.5 : 10.5}`, up = !up);
      return d;
    };
    const svg = this.tear.querySelector("svg")!;
    svg.setAttribute("viewBox", `0 0 ${W} 16`);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.querySelector("path")!.setAttribute("d", `${teeth(0, Math.floor((W - gap) / 2))} ${teeth(Math.ceil((W + gap) / 2), W)}`);
  }

  /** A turn's pieces. `live`: it is the turn the lead is answering, where what it is writing and its working show. */
  #turn(turn: Turn, live: boolean): { you: string; pieces: Piece[] } {
    // (only while connected: what the harness said last is not what it does now when nothing comes through)
    const at = this.#at(), on = !!at?.live, busy = live && on && working(S.agents), talking = live && on && /\S/.test(S.live.get("lead") ?? "");
    const from = turn.you?.by.kind === "you" && turn.you.by.device !== S.me ? S.devices.get(turn.you.by.device)?.name : undefined;
    // (a command the person said is a small chip, not a bubble; /clear is a divider: what is above it stays, and Cora
    // starts fresh below it. Of /clear and /compact, what came of them is said on the chip, not as work)
    const cmd = turn.you?.by.kind === "you" ? command(turn.you.text) : undefined;
    const quietPlan = cmd?.name === "plan" && (!cmd.rest || cmd.rest === "off");
    if (cmd && (cmd.name === "clear" || cmd.name === "compact" || quietPlan)) {
      const run = turn.steps.find((s) => s.agent === "lead"), state = run?.state ?? (run ? "none" : busy ? "running" : "sent");
      const items = timeline(turn.items).map((it, i) => this.#item(it, "", i, at, at && windows(at.logs, at.now, at.confirmed), undefined));
      return { you: chip(cmd, state, run?.note), pieces: items };
    }
    const you = !turn.you ? "" : cmd ? chip(cmd, "sent") : `<div class="b me">${from ? `<span class="from">${esc(from)}</span>` : ""}${typed(turn.you.text)}</div>`;
    if (!turn.steps.length && !turn.items.length && !busy && !talking) return { you, pieces: [] };
    // A single turn can contain a progress update, more actions, then an answer.
    // Keep each run with the message that followed it in the verified log.
    let first = 0;
    const through = (seq: number) => {
      const start = first;
      while (first < turn.steps.length && turn.steps[first].seq < seq) first++;
      return this.#work(turn.steps.slice(start, first), on);
    };
    const open = at && windows(at.logs, at.now, at.confirmed);
    const pieces = timeline(turn.items).map((it, i) => {
      const reply = (it.kind === "say" && it.line.by.kind === "agent") || (it.kind === "note" && it.failed);
      return this.#item(it, reply ? through(it.line.seq) : "", i, at, open, turn.you?.text);
    });
    const work = through(Infinity);
    // (what is being said is set into this bubble as it comes: the piece itself stays the same)
    // (the bubble that types is the lead's: an agent it handed a task to works in its steps alone)
    const waitedSec = busy && !talking ? Math.floor(((at?.now ?? Date.now()) - (turn.steps.at(-1)?.at ?? turn.first.at)) / 1000) : 0;
    const waitNote = waitedSec >= 30 ? `<span class="wait-slow">${esc(waitedSec < 60 ? t("Waiting on model for {n}s", { n: waitedSec }) : t("Waiting on model for {n}m", { n: Math.floor(waitedSec / 60) }))}</span>` : "";
    const tail = (busy && working(S.agents, "lead")) || talking
      ? { k: "tail", html: `<div class="b cora live" aria-live="off">${work}<div class="say">${talking ? "" : `<span class="typing" role="img" aria-label="${esc(t("Thinking it through"))}"><i></i><i></i><i></i></span>${waitNote}`}</div></div>` }
      : undefined;
    if (tail) pieces.push(tail);
    else if (work) pieces.push({ k: "lead", html: `<div class="b cora work-only">${work}</div>` });
    return { you, pieces };
  }

  /** Keep the last two actions and any active Stop controls visible. One list keeps the original order. */
  #work(steps: Step[], on: boolean): string {
    if (!steps.length) return "";
    const earlier = (step: Step, i: number) => steps.length > 3 && i < steps.length - 2 && step.state !== "running";
    const folded = steps.filter(earlier);
    const more = folded.length
      ? `<button type="button" class="work-more" data-first-step="${steps[0].seq}" aria-expanded="false" title="${esc(t("Earlier steps"))}">${ICON.next}<span>${esc(summary(folded))}</span></button>`
      : "";
    const rows = steps.map((step, i) => {
      const row = this.#step(step, on);
      return earlier(step, i) ? `<div class="earlier">${row}</div>` : row;
    });
    return `<div class="steps">${more}${rows.join("")}</div>`;
  }

  /**
   * A step, as the records say it ended: running (a pulse, while connected), done (a tick), failed (a quiet mark, and
   * the box's few words), stopped (a small square), or not known (an older record, or one the box lost sight of: no
   * tick, since nothing says it went well). One that opens a file is a button: a file the person's files can open (in
   * /work or /shared); one in an agent's own home is that agent's alone, and its step is words.
   */
  #step(s: Step, on: boolean): string {
    const who = s.agent !== "lead" ? `<b class="who">${esc(shown(s.agent))}</b> ` : "";
    const path = s.path && opens(s.path) ? s.path : undefined;
    const state = s.state ?? "none", tag = path ? "button" : "div";
    const mark = state === "running" ? (on ? '<span class="pulse"></span>' : '<span class="sm"></span>')
      : state === "none" ? (path ? fileIcon(path) : ICON.steps)
      : `<span class="sm" role="img" aria-label="${esc(state === "done" ? t("Done") : state === "failed" ? t("Failed") : t("Stopped"))}">${state === "done" ? ICON.check : state === "failed" ? "!" : ""}</span>`;
    const note = s.note ? ` <span class="sn">(${esc(s.note)})</span>` : "";
    // (an agent the lead handed a task to is stopped from its step: by its own name, which stops that task alone. The
    // link stands beside the step, not in it, since a step that opens a file is itself a button)
    const stop = state === "running" && s.agent !== "lead" && !s.agent.startsWith("lead/") && working(S.agents, s.agent)
      ? `<button class="s-link step-stop" type="button" data-stop-agent="${esc(s.agent)}" aria-label="${esc(t("Stop only {agent}’s task", { agent: shown(s.agent) }))}" title="${esc(t("Stop only {agent}’s task", { agent: shown(s.agent) }))}">${ICON.stop}</button>`
      : "";
    const row = `<${tag} class="step${path ? " opens" : ""}${state === "running" ? " live" : ""}" data-state="${state}"${path ? ` type="button" data-file="${esc(path)}" title="${esc(t("Open {path}", { path }))}"` : ""}>${mark}<span>${who}${esc(s.text)}${note}</span>${path ? ICON.next : ""}</${tag}>`;
    return stop ? `<div class="step-with-stop">${row}${stop}</div>` : row;
  }

  #item(it: TimelineItem, work: string, i: number, at: Now | undefined, open: Win[] | undefined, prompt?: string): Piece {
    if (it.kind === "card") {
      const req = it.req, h = req.hash, st: CardState = at ? stateOf(req, at.logs, at.now, open) : { kind: "ask" };
      // a request a window covers that the computer does not start: after a while its card offers the decision again
      if (st.kind !== "ask" || !at?.live) this.#ticked.delete(h);
      if (st.kind !== "allowed") this.#allowed.delete(h);
      else if (!this.#allowed.has(h)) this.#allowed.set(h, performance.now());
      const late = st.kind === "allowed" && performance.now() - this.#allowed.get(h)! >= LATE_MS;
      const ctx = { logs: at?.logs, now: at?.now ?? Date.now(), confirmed: at?.confirmed ?? -1, live: !!at?.live, ticked: this.#ticked.has(h), error: this.#errors.get(h), sending: [...this.#sent].some((s) => s.endsWith(h)), late };
      return { k: `card:${h}`, html: card(req, st, ctx), wire: (node) => (this.#wire(node, req), this.#ends(node)) };
    }
    if (it.kind === "ask") {
      const a = it.ask, h = a.hash;
      if (a.end) this.#picks.delete(h);
      const ctx = { live: !!at?.live, sending: [...this.#sent].some((s) => s.endsWith(h)), error: this.#errors.get(h), picks: this.#picks.get(h) };
      return { k: `ask:${h}`, html: askCard(a, ctx), wire: (node) => this.#wireAsk(node, a) };
    }
    if (it.kind === "device") {
      const { note, next } = it;
      const review = note.what === "joined" ? (note.id === S.me ? next : note) : undefined;
      return {
        k: `device:${note.seq}:${note.id}`,
        html: deviceNote(note, next, review),
        wire: review && ((node) => node.querySelector("button")!.addEventListener("click", () => this.#act.device(review.id))),
      };
    }
    const k = `item:${it.line.seq}:${i}`;
    // A turn that failed: Io's sentence where the answer would have been, and what the agent's software or its model
    // said about it folded away under it, there to be read and not loud.
    if (it.kind === "note" && it.failed) {
      const by = it.line.by, who = by.kind === "agent" && by.name !== "lead" ? `<span class="who">${esc(shown(by.name))}</span>` : "";
      const quote = it.failed.quote ? `<details class="why"><summary>${t("Details")}</summary><div class="quote">${esc(it.failed.quote)}</div></details>` : "";
      // (one action: the one that fixes it. A model that refused its key, or a trial that is used up, is fixed by
      // another model; anything else by asking again)
      const fix = /\bkey\b|vault|allowance|trial|no model/i.test(`${it.line.text} ${it.failed.quote ?? ""}`) ? "model" : prompt && !command(prompt) ? "retry" : "";
      const actions = fix ? `<div class="fail-actions"><button class="s-link" type="button" data-fail="${fix}">${fix === "model" ? t("Switch model") : t("Try again")}</button></div>` : "";
      return {
        k,
        html: `<div class="b cora fail">${work}${who}<div class="said-io"><span class="fm" aria-hidden="true"></span><div><p dir="auto">${esc(it.line.text)}</p>${actions}${quote}</div></div></div>`,
        wire: (node) => {
          node.querySelector('[data-fail="retry"]')?.addEventListener("click", () => prompt && this.#act.retryTurn(prompt));
          node.querySelector('[data-fail="model"]')?.addEventListener("click", () => this.#act.model());
        },
      };
    }
    if (it.kind === "note") {
      const raw = it.line.text;
      const stoppedPrefix = "The agent was stopped: everything it had running in its workspace was ended, and it was started again.";
      const calm = raw === stoppedPrefix ? "" : raw.startsWith(`${stoppedPrefix} `) ? raw.slice(stoppedPrefix.length + 1) : raw;
      return { k, html: calm ? `<div class="note">${esc(calm.replaceAll("in the settings, in the line that shows the model", t("in Settings")))}</div>` : `<div class="note" hidden></div>` };
    }
    if (it.kind === "stop") {
      const who = it.line.by.kind === "agent" ? shown(it.line.by.name) : t("Your workspace");
      const what = HASH.test(it.line.text) ? t("a script") : it.line.text === "lead" ? S.name : shown(it.line.text);
      return { k, html: `<div class="note">${esc(it.line.by.kind === "you" ? t("You stopped {what}", { what }) : t("{who} stopped {what}", { who, what }))}</div>` };
    }
    const by = it.line.by, wire = (node: HTMLElement) => this.#copies(node);
    if (by.kind === "agent" && by.name !== "lead") {
      return { k, html: `<div class="b cora">${work}<span class="who">${esc(shown(by.name))}</span><div class="say">${said(it.line.text)}</div>${cut(it.line)}</div>`, wire };
    }
    if (by.kind === "guest") {
      return { k, html: `<div class="b cora guest"><span class="who">${esc(t("{name} (guest)", { name: by.agent }))}</span><div class="say">${said(it.line.text)}</div></div>`, wire };
    }
    return { k, html: `<div class="b cora">${work}<div class="say">${said(it.line.text)}</div>${cut(it.line)}</div>`, wire };
  }
}

/** A message that is not whole says so at its end, plainly: where it was stopped, or where it broke off. */
const cut = (l: Line) => !l.cut ? "" : `<div class="cut">${l.cut === "stopped" ? t("Stopped here") : t("Cut off here")}</div>`;

// what was said is drawn once: an entry never changes
const drawn = new Map<string, string>();
function said(text: string): string {
  let h = drawn.get(text);
  if (h === undefined) {
    if (drawn.size > 2000) drawn.clear();
    drawn.set(text, h = md(text, undefined, undefined, true));
  }
  return h;
}
// What a person wrote is not markdown: it is shown as typed, its line breaks and indentation kept (app.css sets it
// so), and nothing in it is read as a heading, a list or emphasis.
export function typed(text: string): string {
  const at = browserCommandIn(text);
  if (at < 0) return `<p dir="auto">${esc(text)}</p>`;
  return `<p dir="auto">${esc(text.slice(0, at))}<span class="browser-command" dir="ltr" tabindex="0">${esc(text.slice(at))}</span></p>`;
}

function deviceNote(note: DeviceNote, next?: DeviceNote, review?: DeviceNote): string {
  const label = (n: DeviceNote) => `<bdi>${n.id === S.me ? t("This browser") : esc(n.name)}</bdi>`;
  const message = next ? t("{first} and {second} joined", { first: label(note), second: label(next) })
    : note.what === "joined" ? t("{device} joined", { device: label(note) })
    : note.by === note.id ? t("{device} signed out", { device: label(note) }) : t("{device} was removed", { device: label(note) });
  const icon = next
    ? '<svg viewBox="0 0 20 20"><path d="M9 14H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2M8 14v3m-3 0h4"/><rect x="12" y="7.5" width="6" height="10" rx="1.5"/></svg>'
    : note.id === S.me ? ICON.host : ICON.device;
  const button = review
    ? `<button class="s-link" type="button" aria-label="${esc(t("Review {name}", { name: review.name }))}">${t("Review")}${ICON.back}</button>`
    : "";
  return `<div class="note device-note"><span aria-hidden="true">${icon}</span><span>${message}</span>${button}</div>`;
}

/** A command's outcome on its chip, cut to the first sentence. */
const brief = (note = "") => {
  const first = note.split(/(?<=[.!?])\s/)[0].trim();
  return first.length > 64 ? `${first.slice(0, 63).trimEnd()}…` : first;
};

/**
 * A command the person said, as a chip on their side: /compact with what came of it, /goal with what the goal is;
 * /clear as the divider under which Cora starts fresh. `state`: of the step Cora's software said it as (sent: none came).
 */
function chip(c: { name: string; rest: string }, state: string, note?: string): string {
  if (c.name === "clear") {
    return state === "failed" ? `<div class="note">${t("Couldn’t start fresh")}${note ? `. ${esc(note)}` : ""}</div>`
      : `<div class="clear-line${state === "sending" ? " sending" : ""}" role="separator"><span>${esc(t("{name} started fresh", { name: S.name }))}</span></div>`;
  }
  const says = (c.name === "goal" && c.rest) || (c.name === "plan" && c.rest && c.rest !== "off") ? `<span class="cmd-t">${esc(c.rest)}</span>`
    : `${c.name === "plan" && c.rest === "off" ? '<span class="cmd-t">off</span>' : ""}${
      state === "running" ? `<span class="cmd-st"><span class="pulse"></span>${t("working")}</span>`
        : state === "done" ? `<span class="cmd-st">${esc(brief(note) || t("done"))}</span>`
        : state === "failed" || state === "stopped" ? `<span class="cmd-st no">${state === "stopped" ? t("stopped") : esc(brief(note) || t("didn’t run"))}</span>` : ""
    }`;
  return `<div class="cmd-said${state === "sending" ? " sending" : ""}"><span class="cmd-chip"><code>/${esc(c.name)}</code>${says}</span></div>`;
}

const OUTCOME = new Map(Object.entries({ ran: t("Ran"), failed: t("Failed"), timeout: t("Ran out of time"), stopped: t("Stopped"), interrupted: t("Interrupted") }));

// Letters, digits, punctuation and signs: what is known to draw something. Anything else that is not plain text is
// shown as its number, also where the list of what cannot be seen (UNSEEN) does not know it yet.
const DRAWS = /[\p{L}\p{N}\p{P}\p{S}]/u;

/**
 * A script (or the folder it runs in) as it is shown before it is signed. Plain text (letters, digits and signs of
 * the keyboard, tabs, line breaks) is drawn as it is. Anything else is marked: a character that cannot be seen is
 * drawn as its number, one from another alphabet stays readable and is set off, so that nothing on the card passes
 * for something it is not. Lines that are truly empty, three or more in a row, are drawn as one line that says how
 * many there are; a line of anything else, spaces too, is a line.
 */
export function script(text: string): { html: string; odd: boolean; lines: number } {
  const lines = text.split("\n");
  let odd = false, out = "";
  const line = (l: string) => {
    let s = "", i = 0;
    const end = l.length - (l.match(/[ \t]+$/)?.[0].length ?? 0);
    for (const ch of l) {
      const code = ch.codePointAt(0)!, plain = (code >= 0x20 && code <= 0x7e) || ch === "\t";
      if (plain && i < end) s += esc(ch);
      else {
        odd = true;
        const draws = !plain && !UNSEEN.test(ch) && DRAWS.test(ch);
        s += `<mark class="odd" title="U+${code.toString(16).toUpperCase().padStart(4, "0")}">${plain ? (ch === "\t" ? "\\t" : "␣") : draws ? esc(ch) : `\\u{${code.toString(16)}}`}</mark>`;
      }
      i += ch.length;
    }
    return s;
  };
  for (let i = 0; i < lines.length; i++) {
    let run = 0;
    while (i + run < lines.length && lines[i + run] === "") run++;
    if (run >= 3) {
      out += `<span class="gap">⋯ ${esc(t("{n} empty lines", { n: run }))} ⋯</span>\n`;
      i += run - 1;
      continue;
    }
    out += line(lines[i]) + (i < lines.length - 1 ? "\n" : "");
  }
  return { html: out, odd, lines: lines.length };
}

export interface CardCtx {
  logs?: Logs;
  now: number; // the door's time
  confirmed: number;
  live: boolean; // connected: a press can go somewhere
  ticked?: boolean;
  error?: string;
  sending?: boolean;
  late?: boolean; // a window covers it, and the computer has not started it for a while
}

/**
 * A request for the door: the exact script, who asked, as whom and where it runs and for how long (all of which the
 * signature covers), and what became of it. A yes may open a window (the tick): scripts it covers run without asking
 * until it closes, and each still shows here with its output.
 */
export function card(req: Request, st: CardState, c: CardCtx): string {
  const s = script(req.command), folder = req.cwd === undefined ? undefined : script(req.cwd);
  const by = req.by, name = by.kind === "you" ? S.devices.get(by.device)?.name : undefined;
  // (an agent's name is the sandbox's to choose: in a box of its own, so that one called "you" does not read as you)
  const asker = by.kind === "you" ? by.device === S.me ? t("You") : name ? t("You, on {device}", { device: esc(name) }) : t("You, on another device")
    : by.kind === "agent" && by.name !== "lead" ? t("The agent {agent}", { agent: `<code class="val">${esc(by.name)}</code>` }) : esc(S.name);
  // times are the door's; they are said as this device's clock will show them
  const clock = (t: number) => hhmm(Date.now() + t - c.now);
  const off = c.live && !c.sending ? "" : " disabled", level = req.sudo ? "sudo" : "you";
  const buttons = `<div class="ask-b"><button class="cbtn solid" type="button" data-press="run"${off}>${st.kind === "ask" && c.live && c.ticked ? req.sudo ? t("Run and allow for 15 minutes") : t("Run and allow for 1 hour") : t("Run once")}</button><button class="cbtn" type="button" data-press="no"${off}>${t("Decline")}</button></div>`;
  const line = (cls: string, mark: string, text: string) => `<div class="ask-r${cls}">${mark}${text}</div>`;
  const no = (text: string) => line(" no", '<span class="tick">!</span>', text), wait = (text: string) => line("", '<span class="pulse"></span>', text);
  let foot: string;
  if (st.kind === "ask") {
    // (a window is the person's word about what their own agent may ask: it is offered whoever else is in the
    // conversation, since only that agent asks)
    foot = (st.declined ? no(t("The host didn’t run this script. {reason}", { reason: esc(st.declined) })) : "") +
      `<button class="hour" type="button" role="checkbox" aria-checked="${!!c.ticked && c.live}" data-press="tick"${off}><span class="box"></span><span>${
        req.sudo ? t("For {duration}, allow all scripts, including sudo, without asking again.", { duration: span(GRANT_MINUTES.sudo * 60) }) :
          t("For {duration}, allow scripts to run as you without asking again.", { duration: span(GRANT_MINUTES.you * 60) })
      }</span></button>` + buttons;
  } else if (st.kind === "allowed") {
    foot = wait(t("Auto-approved until {time}. Waiting for the host computer", { time: clock(st.window.until) })) +
      (c.late ? `<div class="ask-r">${t("The script hasn’t started. You can still run or decline it.")}</div>${buttons}` : "");
  } else if (st.kind === "approved") foot = wait(t("Approved{where}. Waiting for the host computer", { where: on(st.by) }));
  else if (st.kind === "lapsed") {
    foot = no(st.why === "gone"
      ? t("Approved{where}. The approving device was removed, so the script won’t run.", { where: on(st.by) })
      : t("Approved{where}. The host didn’t start the script in time. Ask again to retry.", { where: on(st.by) }));
  } else if (st.kind === "running") {
    const where = st.by ? on(st.by) : st.window ? t(" (auto-approved)") : "";
    foot = wait(`${t("Running since {time}{where}", { time: clock(st.since), where })}<button class="s-link" type="button" data-stop${off}>${t("Stop script")}</button>`);
  } else if (st.kind === "refused") foot = line(" no", '<span class="tick">–</span>', t("Not run{where}", { where: on(st.by) }));
  else if (st.kind === "unrun" && st.withdrawn) foot = no(t("Request withdrawn. The script was stopped before it began."));
  else if (st.kind === "unrun") foot = no(st.by
    ? t("Approved{where}. The script won’t run. {reason}", { where: on(st.by), reason: esc(st.why) })
    : t("The script won’t run. {reason}", { reason: esc(st.why) }));
  else foot = result(st.result, st.by ? on(st.by) : st.window ? t(" (auto-approved)") : "");
  if (c.error) foot += `<div class="ask-r no err"><span class="tick">!</span>${esc(c.error)}</div>`;
  // the window this card's own yes opened, for as long as it matters
  const d = c.logs?.roster.decisions.get(req.hash), w = d && windowOf(d, c.logs!, c.now, c.confirmed);
  if (w?.state === "open") {
    foot += `<div class="win"><span>${t("{permission} without asking until {time}", { permission: runs(w.level), time: clock(w.until) })}</span>
      <button class="s-link" type="button" data-press="revoke"${off}>${t("End now")}</button></div>`;
  } else if (w?.state === "ending") {
    foot += `<div class="win"><span class="pulse"></span><span>${t("Ending auto-approval. The host computer has not confirmed the change yet.")}</span></div>`;
  } else if (w) {
    const message = w.state === "never" ? t("Auto-approval didn’t start because the participants changed.")
      : w.state === "ended" ? t("Auto-approval ended.")
      : w.state === "closed" ? t("Auto-approval ended at {time}.", { time: clock(w.until) })
      : t("Auto-approval ended when the approving device was removed.");
    foot += `<div class="win done">${message}</div>`;
  }
  return `<div class="ask host${req.sudo ? " sudo" : ""}${st.kind !== "ask" ? " settled" : ""}"><div class="ask-h"><span class="ask-i">${ICON.host}</span><b>${heading(st, !!c.late)}</b>${
    req.sudo ? '<span class="badge">sudo</span>' : ""
  }</div>${
    st.kind === "ask" || st.kind === "allowed" ? `<p class="host-scope">${t("Runs outside the workspace on the computer where Io is installed.")}</p>` : ""
  }<dl class="facts" title="${esc(t("Asked at {time}", { time: hhmm(req.at) }))}"><dt>${t("Asked by")}</dt><dd>${asker}</dd></dl><pre class="script">${s.html}</pre><dl class="facts"><dt>${t("Runs as")}</dt><dd>${level === "sudo" ? t("root (sudo)") : t("Your user account")}</dd><dt>${t("Folder")}</dt><dd>${
    folder ? `<code class="val">${folder.html}</code>` : t("your home folder")
  }</dd><dt>${t("Time limit")}</dt><dd>${span(req.timeout ?? 600)}${s.lines > 1 ? `, ${t("{n} lines", { n: s.lines })}` : ""}</dd></dl>${
    s.odd || folder?.odd ? `<details class="ask-odd"><summary>${t("Some characters are marked")}</summary>${t("Io marks unusual characters and shows invisible ones by their Unicode number.")}</details>` : ""
  }${foot}</div>`;
}

/** A card's heading: the question while it is one (nobody decided, or a window's yes is late), then what became of it. */
function heading(st: CardState, late: boolean): string {
  if (st.kind === "ask" || (st.kind === "allowed" && late)) return t("Run this script on the host computer?");
  return st.kind === "allowed" ? t("Auto-approved on the host computer") : st.kind === "approved" ? t("Approved to run on the host computer")
    : st.kind === "running" ? t("Running on the host computer") : st.kind === "done" ? t("Ran on the host computer") : t("Not run on the host computer");
}

/** What a window lets through, in words. */
export const runs = (level: "you" | "sudo") => level === "sudo" ? t("All scripts, including sudo, can run") : t("Scripts can run as you");

/** How a script ended, by the door's signed word: the outcome, what the door has to say about it, and the end of what it printed. */
function result(r: NonNullable<Request["result"]>, extra: string): string {
  const ok = r.outcome === "ran" && (r.exit ?? 0) === 0;
  const facts = [OUTCOME.get(r.outcome) ?? t("Ended"), r.exit !== undefined && r.exit !== 0 ? t("exit {code}", { code: r.exit }) : "", r.ms !== undefined ? seconds(r.ms) : ""].filter(Boolean).join(", ");
  const remarks = [
    r.lost ? t("Its output was not kept.") : "",
    r.bytes !== undefined ? t("It printed {size}. Only the first part was saved.", { size: size(r.bytes) }) : "",
    r.left ? t("Something it started is still running.") : "",
    esc(r.note ?? ""), // (the door's own sentence about the run)
  ].filter(Boolean).join(" ");
  const lines = (r.output ?? "").trimEnd().split("\n"), before = lines.length - 40;
  return `<div class="ask-r${ok ? "" : " no"}"><span class="tick">${ok ? "✓" : "!"}</span>${esc(facts)}${extra}${remarks ? `<div class="ask-said">${remarks}</div>` : ""}${
    r.output?.trim() ? `<pre class="out">${before > 0 ? `<span class="gap">⋯ ${t("{n} lines before", { n: before })} ⋯</span>` : ""}${esc(lines.slice(-40).join("\n"))}</pre>` : ""
  }</div>`;
}

/** A length of time in seconds, as it is: "45 s", "10 minutes", "an hour", "2 min 30 s". */
function span(s: number): string {
  const m = Math.floor(s / 60), r = s % 60;
  return m === 0 ? t("{n} s", { n: r }) : r ? t("{m} min {s} s", { m, s: r }) :
    m === 60 ? t("an hour") : m === 1 ? t("1 minute") : t("{n} minutes", { n: m });
}

/** Where a decision was made: here, or on which of your devices. */
function on(device: string): string {
  const name = S.devices.get(device)?.name;
  return device === S.me ? t(" (decided here)") : name ? t(" (decided on {device})", { device: esc(name) }) : "";
}

const decimal = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const seconds = (ms: number) => ms < 1000 ? t("{n} ms", { n: ms }) : ms < 60_000 ? t("{n} s", { n: decimal.format(ms / 1000) }) :
  t("{n} min", { n: Math.round(ms / 60_000) });
const size = (n: number) => n < 1 << 20 ? t("{n} KB", { n: Math.max(1, Math.round(n / 1024)) }) : t("{n} MB", { n: decimal.format(n / (1 << 20)) });

const copyFeedback = new WeakMap<HTMLElement, number>();
async function copyText(b: HTMLElement): Promise<void> {
  const code = b.classList.contains("copy"), label = code ? t("Copy the code") : t("Copy reply");
  const source = code ? b.parentElement?.querySelector("pre") : b.closest(".b")?.querySelector<HTMLElement>(".say");
  if (!source) return;
  let result = t("Copied");
  try {
    await navigator.clipboard.writeText(code ? source.textContent : source.innerText.trim());
  } catch {
    if (!source.isConnected) return;
    getSelection()?.selectAllChildren(source);
    result = t("Copy manually");
  }
  clearTimeout(copyFeedback.get(b));
  // On a short reply there may be no room for the confirmation to the left.
  if (!code) b.classList.toggle("after", b.getBoundingClientRect().left < 128);
  b.classList.add("done");
  b.setAttribute("aria-label", result);
  copyFeedback.set(b, setTimeout(() => {
    b.classList.remove("done");
    b.setAttribute("aria-label", label);
  }, 2000));
}

export function codeButtons(blocks: NodeListOf<HTMLPreElement>): void {
  for (const pre of blocks) {
    const box = el(`<div class="code-b"><button class="copy" type="button" aria-label="${esc(t("Copy the code"))}" title="${esc(t("Copy code"))}">${ICON.copy}</button></div>`);
    pre.replaceWith(box);
    box.prepend(pre);
    box.querySelector("button")!.onclick = (e) => void copyText(e.currentTarget as HTMLElement);
  }
}
