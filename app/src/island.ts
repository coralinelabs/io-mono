// Cora's island, at the window's right: a pill at rest (her name, what she is doing, her helpers' dots) that grows in
// place to the size of what it holds. Open, it holds the workspace's screen (its desktop), your projects (the
// workspace's /work), entered rather than expanded, and the files lately worked on; a file opens wide, in glass, with
// what changed since you last looked marked. At its foot, how this browser came to the workspace, and the settings:
// the name, the backdrop, your devices.
// Beside the pill, whatever runs without asking right now, with the way to end it.
// What signs here (Add, Remove, Sign out, End now, the link for a new device) is a control (press.ts), made for the
// device or window it was drawn for; a press counts only while the device list is the one that was drawn.
// In the extension's page (target.ts) the settings also hold the field where a pairing link is pasted: the served page
// takes one from its address, and the extension's takes nothing from there.
import { teamRows } from "./studio_team.ts";
import { b64 as b64Bytes, UNSEEN } from "../../src/core/bytes.ts";
import { checkPublic, fingerprint, fpOf, safetyCode } from "../../src/core/keys.ts";
import { normalizeModelUrl } from "../../src/core/log.ts";
import { decodeLetNote, encodeLetNote, type LetNote } from "../../src/core/note.ts";
import type { KeptSecret, ModelSaid, VaultState } from "../../src/core/seal.ts";
import type { ModelAnswer, ScreenFrame, ScreenInput } from "../../src/core/wire.ts";
import { scope, vaultLocked } from "./asks.ts";
import { hhmm, runs } from "./chat.ts";
import { colorsOf, fileIcon, folderIcon, ICON, projectColors } from "./icons.ts";
import { type removal, type Win, team, working } from "./model.ts";
import { $, el, html, readingArea, S } from "./page.ts";
import { drawNumbers } from "./numbers.ts";
import { onPress, type Press } from "./press.ts";
import type { ModelPress } from "./session.ts";
import { chooseMode, choosePlace, chooseTheme, syncAppearance } from "./appearance.ts";
import * as store from "./store.ts";
import { DOMAIN, EXTENSION, GUIDE_DOMAIN, OWN_PAGE } from "./target.ts";
import { esc, fileHTML, hostOf, lineChanges, modelLine, modelLocation } from "./text.ts";
import { apiOf } from "./asks.ts";

/** One of your devices, as the list shows it. */
export interface Device {
  id: string;
  name: string;
  me: boolean;
  fp: string; // its fingerprint: what it shows on its own screen, and what the computer asks for
  from: string; // who let it in, and when
}

/** Someone at work now: their name, what they are doing (the last step they took), and since when (the lead's). */
export interface Work {
  agent: string;
  name: string;
  doing: string;
  since?: string;
}

export interface IslandActions {
  files(op: "list" | "read" | "write" | "chunk" | "zip" | "put", path: string, text?: string, rev?: string, as?: string, offset?: number, len?: number): Promise<unknown>;
  say(text: string): void;
  discuss(path: string): void;
  rename(name: string): void;
  draft(task: "agent" | "project"): void;
  connected(): boolean;
  /** Not connected for a while: the workspace may be gone for good. */
  gone(): boolean;
  recent(): string[];
  watch(on: boolean): void; // the workspace's desktop, live, while the island shows it
  input(i: ScreenInput): void; // taking it over
  stopLead(): void;
  /** Dial now: the person asked, while the connection is down. */
  retry(): void;
  boxId(): string;
  /** How this browser came to its workspace: its address, or when it joined by a link. */
  how(): string;
  devices(): Device[];
  /** The device list as it stands (its last change): a press signs only against the list that was drawn. */
  list(): string;
  removal(id: string): ReturnType<typeof removal> | undefined;
  /** Devices removed here whose removal the workspace's door has not confirmed yet. */
  unconfirmed(): string[];
  /** The link this browser opened for a new device, while it can be used. */
  opened(): { link: string; until: number } | undefined;
  /** A pairing link the person pasted here (the extension's page). True when it became a question to them. */
  offer(text: string): boolean;
  promised(): boolean | undefined;
  /** After a setup by a note: whether the installer's six numbers were checked here, or not (yet). */
  numbers(): "open" | "closed" | "checked" | undefined;
  checkNumbers(text: string): Promise<boolean>;
  letTarget(): string | undefined;
  /** The door's time as this browser counts it, which an enrollment note's time is held to (SPEC §11). */
  doorNow(): number;
  submitLetNote(p: Press, text: string): Promise<void>;
  remove(p: Press, id: string): Promise<unknown>;
  pair(p: Press): Promise<unknown>;
  forget(p: Press): Promise<unknown>;
  revoke(p: Press, request: string): Promise<unknown>;
  /** What the computer's door keeps of secrets, by its own signed list. */
  secrets(): Promise<{ vault?: VaultState; model?: ModelSaid; secrets: KeptSecret[] }>;
  forgetSecret(p: Press, name: string): Promise<{ vault?: VaultState; secrets: KeptSecret[] }>;
  /** The box's model (§18): set at an address, the trial again, or what an address lists, as the door answers. */
  /** `shown`: the number of the choice the settings' line showed as in effect (0: none was ever stated). */
  model(p: Press, q: ModelPress, shown?: number): Promise<ModelAnswer>;
  /** What an address lists (§18), asked of the door: nothing changes, and no press is spent on it. */
  lookModel(q: { url: string; name?: string }): Promise<ModelAnswer>;
  explain(e: unknown, signed: boolean): string;
  studio?(): { name: string; summary: string } | undefined;
  providersUsing?(secret: string): string[];
  openStudio?(tab?: "graphs" | "providers"): void;
  /** Called when the current model state is loaded/updated so the arrival card can stay accurate. */
  onModel?(m: ModelSaid | undefined): void;
  /** The pill and what is beside it, again (something a press came to is to be said there). */
  status(): void;
}
type Entry = { name: string; dir: boolean; size: number };

/**
 * A picture of the computer as an address for an <img>: base64 and nothing else. The sandbox chooses the bytes, so
 * anything that is not a picture's encoding becomes no picture (the device checks this itself, whatever the box did).
 */
function picture(f: ScreenFrame): string {
  return typeof f.jpeg === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(f.jpeg) ? `data:image/jpeg;base64,${f.jpeg}` : "";
}

/** A mark for each line of a file: enough to tell which lines changed since, and not the text itself. */
async function lineMarks(text: string): Promise<string[]> {
  const enc = new TextEncoder();
  return await Promise.all(text.split("\n").map(async (l) => {
    const h = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(l)));
    return String.fromCharCode(...h.subarray(0, 9));
  }));
}

const ROOT = "/work";
/** Where `e` lies within the scrolled `box`, from the top of what it scrolls. */
const within = (e: HTMLElement, box: HTMLElement) => e.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
/** Pictures we preview via binary chunks (data: URL, matching CSP img-src) up to PREVIEW_MAX bytes. */
const IMAGE_MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp", ico: "image/x-icon",
};
const RASTER = new Set([...Object.keys(IMAGE_MIME), "heic", "tif", "tiff"]);
const PREVIEW_MAX = 8 << 20;
const CHUNK_SIZE = 1 << 20;
const formatSize = (n: number): string =>
  n < 1024 ? `${Math.round(n)} B` : n < 1 << 20 ? `${Math.round(n / 1024)} KB` : `${(n / (1 << 20)).toFixed(1)} MB`;
const decodeBase64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
function encodeBase64(chunks: Uint8Array[]): string {
  let total = 0;
  for (const c of chunks) total += c.length;
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) (all.set(c, at), at += c.length);
  let bin = "";
  for (let i = 0; i < all.length; i += 0x8000) bin += String.fromCharCode(...all.subarray(i, i + 0x8000));
  return btoa(bin);
}
/** Text as base64 (its UTF-8 bytes): a drawing in text, put in an image's address. */
const b64 = (text: string) => btoa(Array.from(new TextEncoder().encode(text), (c) => String.fromCharCode(c)).join(""));
/** How many of a folder's entries are drawn: the first so many by name, and the rest are counted and said. */
const SHOWN = 5000;

/** Labels for the agent’s computer and its screen. */
const SCREEN = {
  title: () => `${S.name}’s computer`,
  /** What it is, one press away (its title): never a paragraph in front. */
  about: "A virtual computer in Io with its own browser, terminal, and files.",
  using: (name: string) => `${name} is working`,
  keysOn: "Keyboard active. Press Esc to stop typing.",
  keysOff: "Select the screen to type there",
  older: "Update Io on the computer running it to use drag and right-click.",
  install: "Io couldn’t set up the display. Retrying…",
  installWhy: "Io couldn’t install the Debian packages needed to show the screen.",
  start: "The display didn’t start. Retrying…",
};
const all = (names: string[]) => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
/** A line's more: what it asks before it removes, behind three dots. */

/** Who serves a model, as people name them: the provider by its address, or where it runs. */
const PROVIDERS: Record<string, string> = {
  "api.deepseek.com": "DeepSeek", "api.openai.com": "OpenAI", "api.anthropic.com": "Anthropic", "openrouter.ai": "OpenRouter",
  "api.mistral.ai": "Mistral", "api.groq.com": "Groq", "api.together.xyz": "Together", "generativelanguage.googleapis.com": "Google",
  "api.x.ai": "xAI", "api.fireworks.ai": "Fireworks", "api.moonshot.ai": "Moonshot", "api.cerebras.ai": "Cerebras",
};
function provider(url: string, as?: string): string {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch { /* as it is */ }
  if (PROVIDERS[host]) return PROVIDERS[host];
  if (as && as !== "public") return modelLocation(as, true);
  return host.replace(/^api\./, "") || url;
}

/** The model in a few words, for its line: "deepseek-v4.1 (DeepSeek)", the trial's, and what needs the person, if anything. */
export function modelShort(m: ModelSaid | undefined, now = Date.now()): { text: string; warn?: string } {
  if (!m) return { text: "None yet" };
  if ("own" in m) return { text: `${m.name ?? "Your model"} (${provider(m.own, m.as)})`, warn: m.key === "missing" ? "API key needed" : undefined };
  if (!("trial" in m)) return { text: "None", warn: "Trial unavailable" };
  const text = `Trial model from ${m.trial.by}`;
  return m.trial.ends !== undefined && m.trial.ends <= now ? { text, warn: "Trial ended" } : { text };
}

/**
 * A press under way: a pointer held down, for 2 s at the most (one let go outside the window is not waited on for
 * ever). What is drawn anew while it lasts would take the control from under the pointer, and the press would be
 * lost: the island's parts are drawn anew once it is over instead.
 */
const press = { down: 0, then: [] as (() => void)[] };
const pressing = () => press.down > 0 && Date.now() - press.down < 2000;
const pressed = () => {
  press.down = 0;
  const then = press.then.splice(0);
  // (after the click that the release makes, which comes in the same turn)
  if (then.length) setTimeout(() => then.forEach((f) => f()));
};
if (typeof document !== "undefined") {
  document.addEventListener("pointerdown", () => void (press.down = Date.now()), true);
  document.addEventListener("pointerup", pressed, true);
  document.addEventListener("pointercancel", pressed, true);
}

export class Island {
  state: "rest" | "open" | "file" | "screen" = "rest";
  #picture = ""; // validated once per frame, cleared with the desktop
  shot?: ScreenFrame; // the newest picture of the workspace's desktop
  lastShot = 0; // when it came (a picture in the last few seconds: in use)
  control = false; // you have taken it over
  where: string[] = []; // folders under /work, entered one at a time
  file?: string;
  readonly box = $("island");
  readonly head = $("ihead");
  readonly faces = { open: $("face-open"), file: $("face-file"), screen: $("face-screen") };
  readonly settings = $<HTMLDialogElement>("settings");
  readonly bar = $("bar");
  #act: IslandActions;
  #lookup = 0;
  #looking = new Map<string, number>();
  #browsed = "";
  #positions = new Map<string, number>();
  #filter?: string;
  #allProjects = false;
  #colors = new Map<string, [string, string]>();
  #listing = new Map<string, Entry[] | string>(); // a folder's entries, or why they could not be read
  #more = new Map<string, number>(); // how many of a folder's entries are not among them
  #word = ""; // what the screen's card last said of the desktop
  #stepped = 0; // when a step that an older box does not know was last sent
  #older = false; // the box refused such a step: it is of an earlier release
  #on?: boolean; // whether there was a connection when the open island was last drawn for it
  #opens = 0; // which opening of a file is the current one
  #used = false; // whether the last picture said "in use"
  #giveKeys = false; // the person pressed Take over: the picture drawn next takes the keyboard
  #text?: { path: string; text: string }; // the open text file as it was read: what Download saves instantly
  #fileFrom?: string[]; // listing to return to on Close, or the conversation when opened from there
  #previewCheck = 0;
  #blob?: { path: string; chunks: Uint8Array[]; name: string }; // the open binary image as it was previewed
  #downloading = new Set<string>(); // paths/folders currently streaming a download
  #dlTimer?: ReturnType<typeof setTimeout>;
  #dlMsg?: { text: string; error?: boolean; inFile?: boolean };
  #folderFileIn?: HTMLInputElement;
  #uploadDir?: string;
  #big = false; // the desktop's face fills the window (the person's choice, until they make it small again or close it)
  #idle?: ReturnType<typeof setTimeout>;
  // the settings' own state: what a redraw keeps
  #sure?: string; // the device whose removal is being asked about ("forget": this computer, here)
  #notes = new Map<string, string>(); // what came of a press, by what it was on
  #busy = new Set<string>();
  #secrets?: KeptSecret[]; // what the computer's door said it keeps, when the settings last asked
  #vault?: VaultState; // and whether its vault is open (§6.9)
  #model?: ModelSaid; // and what its model is (§18)
  // (Change pressed: its form, in this memory only. `looked`: the address the door was last asked about, `as` what it
  // is, `models` what it lists, `wants`: it wants a key before it lists anything)
  #modelForm?: { url: string; key: string; name?: string; models?: { id: string; window?: number }[]; looked?: string; as?: string; wants?: boolean };
  #endpointModels?: { url: string; as: string; models: { id: string; window?: number }[]; wants?: boolean; loading?: boolean };
  #quickPick?: string;
  #modelSaid?: string; // (what came of the form, said under the line: not a warning)
  #det = new Set<string>(); // the lines of Settings whose Details are open (a redraw keeps them so)
  #numbers?: HTMLElement; // Keep the field through redraws of an open Settings sheet.
  #menu = false; // the account menu above the footer row
  #menuKeys = false;
  #fromSettings?: HTMLElement;
  #workDrawn = "";
  #barDrawn = "";
  #pillDrawn = "";
  #needs = 0;
  #resume?: "file" | "screen";
  #lastReview?: string;
  #later = new Set<string>(); // the parts to be drawn anew once the press under way is over

  constructor(act: IslandActions) {
    this.#act = act;
    html($("io-mark"), ICON.team);
    this.#editName();
    $("find-toggle").addEventListener("click", () => this.#showChat());
    $("agent-panel").addEventListener("toggle", () => {
      if (!$("agent-panel").matches(":popover-open")) $("atwork").scrollTop = 0;
    });
    $("add-agent").addEventListener("click", () => {
      $("agent-panel").hidePopover();
      this.#showChat();
      act.draft("agent");
    });
    // A press in the empty part of the header still opens or folds the sidebar.
    $("irow").addEventListener("click", (e) => {
      if (!(e.target as Element).closest("button, form, [popover]")) this.head.click();
    });
    // A gate can hide Settings independently of the controls in the sheet.
    this.settings.addEventListener("cancel", (e) => {
      e.preventDefault();
      this.#closeSettings();
    });
    if (typeof MutationObserver === "function") new MutationObserver(() => this.#sheet()).observe(this.settings, { attributes: true, attributeFilter: ["hidden"] });
    this.faces.open.addEventListener("input", (e) => {
      const field = e.target as HTMLInputElement;
      if (field.id === "filter-files") {
        this.#filter = field.value;
        this.#filterFiles();
      }
    });
    this.faces.open.addEventListener("keydown", (e) => {
      if ((e.target as HTMLElement).id !== "filter-files" || e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        this.#toggleFilter();
      } else if (e.key === "Enter") {
        const results = this.#matches();
        if (results.length === 1) {
          e.preventDefault();
          results[0].click();
        }
      }
    });
    this.head.addEventListener("click", () => {
      if (this.state !== "rest") return this.rest();
      if (this.#resume === "screen") return this.screen();
      if (this.#resume === "file" && this.file) {
        this.setState("file");
        this.refreshOpen();
        return;
      }
      this.open();
    });
    $("scrim").addEventListener("click", () => this.rest());
    document.addEventListener("keydown", (e) => {
      // The frontmost Studio dialog owns Escape, including a pending discard prompt.
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("#studio[open]") || $("agent-panel").matches(":popover-open")) return;
      // (the settings or account menu close, and the keyboard is back on the account row)
      if (!this.settings.hidden) return void (e.preventDefault(), this.#closeSettings());
      if (this.#menu) return void this.#acctMenu(false, true);
      if (this.state === "file") return this.#closeFile();
      if (this.state !== "rest") this.rest();
    });
    document.addEventListener("click", (e) => this.#click(e));
    this.settings.addEventListener("input", (e) => {
      const t = e.target as HTMLInputElement;
      if (t.id === "agent-name") {
        act.rename(t.value);
        for (const label of this.settings.querySelectorAll("[data-agent-name]")) label.textContent = S.name;
      }
    });
    // a pasted pairing link: it becomes a question at the gate (the settings step aside for it), or a line here
    this.settings.addEventListener("submit", (e) => {
      const id = (e.target as HTMLElement).id;
      if (id === "s-enrollment-form") {
        e.preventDefault();
        if (!e.isTrusted) return;
        const input = $<HTMLInputElement>("s-enrollment"), text = input.value;
        input.value = "";
        void this.reviewLetNote(text);
        return;
      }
      if (id !== "s-paste") return;
      e.preventDefault();
      this.says("");
      const link = $<HTMLInputElement>("s-link");
      if (act.offer(link.value)) (link.value = "", this.#prefs(false));
    });
    document.addEventListener("visibilitychange", () => !document.hidden && this.layout());
    if (typeof ResizeObserver === "function") new ResizeObserver(() => this.state === "rest" && this.layout()).observe($("irow"));
    this.setState("rest");
  }

  // ---- sizes: the island is as tall as what it holds; the conversation makes room beside it ----
  layout(): void {
    const W = innerWidth, H = $("app").clientHeight, phone = W <= 720, full = H - (phone ? 16 : 40);
    // (at rest the pill is as wide as what it says, and never wider than the window: its line gives way first)
    const cap = W - (phone ? 24 : 40);
    this.box.style.setProperty("--icap", `${cap}px`);
    let w = this.state === "rest" ? Math.min(cap, $("irow").scrollWidth + 2)
      : phone ? W - 16 : this.state === "open" ? 354 : this.state === "screen" ? (this.#big ? W - 40 : Math.round(Math.min(760, Math.max(560, W * 0.46))))
      : Math.round(Math.min(720, Math.max(520, W * 0.5)));
    // Beside the conversation only while the conversation keeps a width one can read and write in: in a narrower
    // window the island lies over it, as it does on a phone.
    const over = phone || (this.state !== "rest" && W - (w + 40) < 380);
    if (over && !phone) w = Math.min(w, W - 40);
    this.box.style.setProperty("--iw", `${w}px`);
    if (this.state !== "rest") this.box.style.setProperty("--fw", `${w}px`); // faces keep their width while it grows
    let h = 48;
    if (this.state === "file" || this.state === "open") h = full;
    else if (this.state === "screen") {
      this.#fitShot(w);
      const inner = this.faces.screen.querySelector<HTMLElement>(".inner");
      h = Math.min(full, 48 + (inner?.offsetHeight ?? 0));
    }
    this.box.style.setProperty("--ih", `${h}px`);
    const room = this.state === "rest" || over ? 0 : w + 40;
    $("app").style.setProperty("--island-room", `${room}px`);
    // The finder sits just left of the controls. On phones it gets its own line.
    $("chat").style.setProperty("--find-room", this.state === "rest" ? `${w + 32}px` : "0px");
    const modal = over && this.state !== "rest";
    $("scrim").hidden = !modal;
    $("chat").inert = modal || !this.settings.hidden;
    this.#labelReview(modal);
    if (modal && this.settings.hidden && !this.box.contains(document.activeElement)) this.head.focus({ preventScroll: true });
  }

  setState(next: "rest" | "open" | "file" | "screen", resume?: "file" | "screen"): void {
    const watching = (s: string) => s === "open" || s === "screen";
    if (watching(next) !== watching(this.state)) this.#act.watch(watching(next));
    // (leaving the screen while in control hands the desktop back: nobody holds it from a face that is closed)
    if (next !== "screen" && this.control) (this.control = false, this.#step({ type: "release" }));
    if (next !== "screen") this.#big = false;
    if ($("agent-panel").matches(":popover-open")) $("agent-panel").hidePopover();
    this.state = next;
    this.#resume = resume;
    this.box.dataset.state = next;
    this.head.setAttribute("aria-expanded", String(next !== "rest"));
    this.#labelHead();
    if (next === "rest" && this.box.contains(document.activeElement)) this.head.focus({ preventScroll: true });
    for (const [name, face] of Object.entries(this.faces)) {
      face.classList.toggle("on", name === next);
      (face as HTMLElement & { inert: boolean }).inert = name !== next;
    }
    // Leaving the workspace or switching views dismisses its overlays.
    if (next !== "open") (this.settings.hidden = true, this.#menu = false);
    this.#sheet();
  }

  /** Settings shown, or not: at once (what their `hidden` says, set anywhere, is followed a moment later as well). */
  #prefs(on: boolean): void {
    this.settings.hidden = !on;
    this.#sheet();
  }

  #closeSettings(): void {
    const from = this.#fromSettings;
    this.#prefs(false);
    if (from?.isConnected && from.getClientRects().length) from.focus({ preventScroll: true });
    else if (this.state === "open") this.faces.open.querySelector<HTMLElement>('[data-go="account"]')?.focus();
    else $("input").focus({ preventScroll: true });
  }

  /** Keep the native modal and its short-lived fields in sync with the workspace. */
  #sheet(): void {
    const on = !this.settings.hidden;
    if (on && !this.settings.open) this.settings.showModal();
    if (!on && this.settings.open) {
      this.settings.close();
      this.#fromSettings = undefined;
      // A hidden sheet must not retain an API key, a pairing link or a pending confirmation.
      this.#clearEnrollment();
      if (this.#modelForm) this.#modelForm.key = "";
      this.#modelForm = undefined;
      this.#sure = undefined;
      this.#quickPick = undefined;
      this.#numbers = undefined;
      this.settings.replaceChildren();
    }
    (this.faces.open as HTMLElement & { inert: boolean }).inert = on || this.state !== "open";
    this.layout();
  }

  /** The browser left its workspace. Do not reuse listings or previews on its next one. */
  reset(): void {
    this.rest();
    this.#lastReview = undefined;
    this.#fileFrom = undefined;
    this.#opens++;
    this.where = [];
    this.#browsed = "";
    this.#filter = this.file = this.#uploadDir = undefined;
    this.#positions.clear();
    this.#looking.clear();
    this.#listing.clear();
    this.#allProjects = false;
    this.#colors.clear();
    this.#more.clear();
    this.#det.clear();
    this.#numbers = undefined;
    this.#notes.clear();
    this.#dlMsg = this.#text = this.#blob = this.shot = undefined;
    this.#picture = "";
    this.lastShot = 0;
    this.#word = "";
    this.#used = this.#older = false;
    this.#model = this.#modelSaid = this.#endpointModels = undefined;
    this.#secrets = this.#vault = undefined;
    clearTimeout(this.#idle);
    clearTimeout(this.#dlTimer);
    for (const face of Object.values(this.faces)) face.replaceChildren();
  }

  rest(): void {
    this.setState("rest");
  }

  open(): void {
    this.file = undefined;
    this.drawOpen();
    this.setState("open");
    void this.#list(this.#path());
  }

  #editName(): void {
    const button = $("rename"), editor = $("name-editor"), input = $<HTMLInputElement>("quick-name");
    const finish = (save: boolean, returnFocus: boolean) => {
      if (editor.hidden) return;
      const name = input.value.trim();
      editor.hidden = true;
      button.hidden = false;
      if (save && name && name !== S.name) this.#act.rename(name);
      this.layout();
      if (returnFocus) button.focus({ preventScroll: true });
    };
    button.addEventListener("click", () => {
      input.value = S.name;
      button.hidden = true;
      editor.hidden = false;
      this.layout();
      input.focus({ preventScroll: true });
      input.select();
    });
    editor.addEventListener("submit", (e) => {
      e.preventDefault();
      finish(true, true);
    });
    editor.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.preventDefault();
      finish(false, true);
    });
    editor.addEventListener("focusout", (e) => {
      if (!editor.contains(e.relatedTarget as Node)) finish(true, false);
    });
  }

  #labelHead(): void {
    const resume = this.#resume === "screen" ? SCREEN.title() : this.#resume === "file" ? this.file?.split("/").pop() : "";
    $("iresume").textContent = resume ?? "";
    const action = resume ? `Return to ${resume}` : this.state === "rest" ? "Open sidebar" : "Close sidebar";
    this.head.title = action;
    this.head.setAttribute("aria-label", [S.name, $("istatus").textContent, action].filter(Boolean).join(", "));
  }

  // A request can arrive in any view, even while reading a long file. Keep its shortcut out of the
  // scrolling contents. When reviewing would close a controlled desktop, say so before the press.
  #labelReview(overlay: boolean): void {
    const button = $("review"), n = this.#needs;
    button.hidden = !n;
    if (!n) return;
    const action = overlay && this.control ? "Release & review" : "Review";
    const label = n > 1 ? `${action} next request (${n} pending)` : `${action} pending request`;
    if (button.title === label) return;
    button.title = label;
    button.setAttribute("aria-label", label);
    const count = n > 1 ? `<b>${n > 99 ? "99+" : n}</b>` : "";
    html(button, `${count ? "" : ICON.ask}${esc(action)}${count}`);
  }

  // Leave a side-by-side view and its scroll position alone. Only a sheet covering chat has to
  // fold away. Returning to a desktop always means watching it, never taking control.
  #showChat(): void {
    if (!$("scrim").hidden) this.setState("rest", this.state === "file" || this.state === "screen" ? this.state : undefined);
  }

  #review(): void {
    const cards = [...$("column").querySelectorAll<HTMLElement>(".ask:not(.settled)")];
    const ready = cards.filter((card) => card.querySelector("[data-press]:enabled"));
    const last = ready.findIndex((card) => card.dataset.k === this.#lastReview);
    const request = ready[last + 1] ?? ready[0] ?? cards[0];
    if (!request) return;
    this.#lastReview = request.dataset.k;
    this.#showChat();
    request.tabIndex = -1;
    request.classList.add("reviewed");
    request.focus({ preventScroll: true });
    // Centre a short request in the readable area. For a long one start with its heading, never
    // its confirmation buttons. Scroll only the conversation, even with an on-screen keyboard.
    const { top, bottom } = readingArea();
    const box = request.getBoundingClientRect();
    $("scroller").scrollTop += box.top - top - Math.max(0, (bottom - top - box.height) / 2);
  }

  /** The first slot always belongs to the lead. A count replaces the two helper slots on larger teams. */
  pill(status: string, needs: number, online: boolean): void {
    const { available, count } = team(S.agents, online);
    const drawn = JSON.stringify([S.name, status, needs, online, available, count]);
    if (drawn === this.#pillDrawn) return;
    if (this.#underPress("pill", () => this.#act.status())) return;
    this.#pillDrawn = drawn;
    $("iname").textContent = S.name;
    $("rename").setAttribute("aria-label", `Rename ${S.name}`);
    const st = $("istatus");
    st.textContent = status;
    const dots = $("idots");
    const slot = (on: boolean) => `<span class="dot${on ? " on" : ""}" aria-hidden="true"></span>`;
    html(dots, slot(available) + (count > 2 ? `<span class="team-count">+${count}</span>` : slot(count > 0) + slot(count > 1)));
    const who = count === 1 ? "1 other agent" : `${count} other agents`;
    const state = !available ? `${S.name} is ${online ? "getting ready" : "offline"}`
      : count ? `${S.name} is working with ${who}` : `${S.name} is online`;
    const hint = !count ? "No other agents working" : !available ? `${who} working` : "";
    const label = [state, hint].filter(Boolean).join(". ");
    $("team-hint").textContent = label;
    dots.setAttribute("aria-label", label + ". Show agents");
    $("team-state").textContent = state;
    $("team-copy").textContent = count ? "You can ask for another perspective on this task."
      : `Ask ${S.name} to split up a task or get a second opinion.`;
    $("add-agent").textContent = count ? "Ask for another agent" : "Ask for an agent";
    this.#labelHead();
    this.#needs = needs;
    if (!needs) this.#lastReview = undefined;
    st.classList.toggle("on", !!status);
    this.box.classList.toggle("needs", !!needs);
    this.#labelReview(!$("scrim").hidden);
    this.box.classList.toggle("off", !online);
    if (this.state === "rest") this.layout();
  }

  /** Activity lives behind the dots so adding helpers never displaces projects or files. */
  atWork(list: Work[]): void {
    const rows = teamRows(list, S.agents);
    const drawn = JSON.stringify(rows);
    if (drawn === this.#workDrawn) return;
    this.#workDrawn = drawn;
    html($("atwork"), rows.map((w) =>
      `<div class="wk${w.child ? " nested" : ""}"><span class="pulse"></span><span class="wk-t"><b>${esc(w.name)}</b>${w.since ? `<small>${esc(w.since)}</small>` : ""}${w.count ? `<small class="wk-count">${esc(w.count)}</small>` : ""}${
        w.doing === "Working" ? "" : `<span title="${esc(w.doing)}">${esc(w.doing)}</span>`
      }</span></div>`
    ).join(""));
  }

  /**
   * Beside the pill: what runs without asking right now, each window with the way to end it, and one quiet line when
   * the computer's door has not confirmed for a while. Drawn again only when it says something else: its controls
   * stay where they are.
   */
  lines(open: Win[], clock: (t: number) => string, door: string, live: boolean, down = ""): void {
    const off = live ? "" : " disabled";
    const rows = open.map((w) =>
      w.state === "ending"
        ? `<div class="bar-l"><span class="pulse"></span><span>Ending auto-approval. Waiting for confirmation…</span></div>`
        : `<div class="bar-l"><span>${runs(w.level)} without asking until ${clock(w.until)}</span><button class="s-link" type="button" data-press="revoke"${off}${this.#busy.has(w.request) ? " disabled" : ""}>End now</button>${
          this.#notes.has(w.request) ? `<small>${esc(this.#notes.get(w.request))}</small>` : ""
        }</div>`
    );
    const markup = rows.join("") + (door ? `<div class="bar-l quiet-l">${esc(door)}</div>` : "") +
      (down ? `<div class="bar-l quiet-l down"><span class="bar-t"><b>${esc(down.split("\n")[0])}</b>${down.includes("\n") ? `<span class="bar-sub">${esc(down.split("\n")[1])}</span>` : ""}</span><button class="cbtn" type="button" id="retry">Try now</button></div>` : "");
    if (markup === this.#barDrawn || this.#underPress("bar", () => this.#act.status())) return;
    this.bar.hidden = !markup;
    html(this.bar, this.#barDrawn = markup);
    this.bar.querySelector("#retry")?.addEventListener("click", () => this.#act.retry());
    const again = () => this.#act.status();
    open.filter((w) => w.state === "open").forEach((w, i) => {
      const b = this.bar.querySelectorAll<HTMLElement>('[data-press="revoke"]')[i];
      if (b) onPress(b, `bar:revoke:${w.request}`, { act: (p) => void this.#do(w.request, true, () => this.#act.revoke(p, w.request), again) });
    });
  }

  /**
   * Whether the part `part` is to wait to be drawn anew: while a press is under way it is, and `again` draws it once
   * the press is over (2 s at the most), once however often it was asked for meanwhile.
   */
  #underPress(part: string, again: () => void): boolean {
    if (!pressing()) return (this.#later.delete(part), false);
    if (!this.#later.has(part)) {
      this.#later.add(part);
      const now = () => void (this.#later.delete(part) && again());
      press.then.push(now);
      setTimeout(now, 2100);
    }
    return true;
  }

  /** Once no press is under way (2 s at the most). */
  #pressOver(): Promise<void> {
    return pressing() ? new Promise((r) => (press.then.push(r), setTimeout(r, 2100))) : Promise.resolve();
  }

  /** One press's work: once at a time, and what comes of it, if it does not go through, said where the press was. */
  async #do(key: string, signed: boolean, go: () => Promise<unknown>, draw: () => void): Promise<void> {
    if (this.#busy.has(key)) return;
    this.#busy.add(key);
    this.#notes.delete(key);
    draw();
    try {
      await go();
    } catch (e) {
      this.#notes.set(key, this.#act.explain(e, signed));
    }
    this.#busy.delete(key);
    draw();
  }

  // ---- open: your projects, entered one folder at a time; what was worked on lately; how you came here ----
  #path(): string {
    return [ROOT, ...this.where].join("/");
  }

  async #list(path: string): Promise<void> {
    if (!this.#act.connected()) return;
    const seq = ++this.#lookup;
    this.#looking.set(path, seq);
    try {
      // the sandbox's own account of a folder: taken as names, kinds and sizes, whatever else it sent
      const raw = await this.#act.files("list", path) as unknown;
      if (this.#looking.get(path) !== seq) return;
      // (which of a long folder's entries are shown is not the sandbox's to choose: the first by name, and how many
      // more there are is said)
      const entries: Entry[] = (Array.isArray(raw) ? raw.slice(0, 200_000) : [])
        .filter((e) => e && typeof e.name === "string" && e.name.length > 0 && e.name.length <= 255 && !e.name.includes("/") && !e.name.startsWith("."))
        .map((e) => ({ name: e.name, dir: e.dir === true, size: Number(e.size) || 0 }))
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      this.#more.set(path, Math.max(0, entries.length - SHOWN));
      const visible = entries.slice(0, SHOWN);
      this.#listing.set(path, visible);
      if (path === ROOT) {
        const names = visible.filter((e) => e.dir).map((e) => e.name);
        this.#colors = projectColors(names);
        if (names.length <= 6) this.#allProjects = false;
      }
    } catch (e) {
      if (this.#looking.get(path) !== seq) return;
      this.#listing.set(path, this.#act.explain(e, false));
    }
    if (this.state === "open" && this.#path() === path) this.drawOpen();
  }

  #matches(): HTMLElement[] {
    return [...this.faces.open.querySelectorAll<HTMLElement>(".cover-w:not([hidden]) .cover,.row-w:not([hidden]) .row")];
  }

  // Search stays local to what is listed. Filter in place so typing never rebuilds a long folder.
  #filterFiles(): void {
    const face = this.faces.open, term = this.#filter?.trim().toLowerCase() ?? "";
    let count = 0;
    const grid = face.querySelector<HTMLElement>(".covers");
    const limit = !!grid && grid.childElementCount > 6;
    const all = face.querySelector<HTMLButtonElement>('[data-go="all-projects"]');
    if (all) all.hidden = !!term;
    for (const row of face.querySelectorAll<HTMLElement>(".cover-w,.row-w")) {
      const button = row.querySelector<HTMLElement>("[data-enter],[data-file]")!;
      const name = button.dataset.enter ?? button.dataset.file ?? "";
      row.hidden = !name.toLowerCase().includes(term) ||
        (limit && !this.#allProjects && !term && count >= 4 && row.parentElement === grid);
      if (!row.hidden) count++;
    }
    const empty = face.querySelector<HTMLElement>(".no-projects");
    if (empty) empty.hidden = !!term;
    grid?.classList.toggle("compact", limit && (this.#allProjects || !!term));
    for (const section of face.querySelectorAll<HTMLElement>(".recent-files")) {
      section.hidden = !section.querySelector(".row-w:not([hidden])");
    }
    const result = face.querySelector<HTMLElement>(".filter-result");
    if (result) result.textContent = term && !count ? "No matches in this list." : "";
  }

  #toggleFilter(): void {
    const field = this.faces.open.querySelector<HTMLInputElement>("#filter-files")!;
    const bar = field.parentElement!;
    const button = this.faces.open.querySelector<HTMLElement>('[data-go="filter"]')!;
    bar.hidden = !bar.hidden;
    button.setAttribute("aria-expanded", String(!bar.hidden));
    this.#filter = bar.hidden ? undefined : "";
    field.value = "";
    this.#filterFiles();
    if (bar.hidden) button.focus();
    else field.focus();
  }

  drawOpen(): void {
    if (this.#underPress("open", () => this.state === "open" && this.drawOpen())) return;
    const path = this.#path(), listing = this.#listing.get(path), more = this.#more.get(path) ?? 0;
    const rest = more && typeof listing === "object"
      ? `<p class="rows-more">The first ${listing.length.toLocaleString("en")} of ${(listing.length + more).toLocaleString("en")} are shown, by name. Ask ${esc(S.name)} for the others.</p>`
      : "";
    const dlBar = () =>
      `<p class="dl-msg${this.#dlMsg?.error ? " err" : ""}" id="dl-msg" role="status"${this.#dlMsg && !this.#dlMsg.inFile ? "" : " hidden"}>${esc(this.#dlMsg && !this.#dlMsg.inFile ? this.#dlMsg.text : "")}</p>`;
    const face = this.faces.open, previous = face.querySelector<HTMLElement>(".scrollpart");
    const same = path === this.#browsed;
    if (previous) this.#positions.set(this.#browsed, previous.scrollTop);
    if (!same) this.#filter = undefined;
    this.#browsed = path;
    const focus = face.querySelector<HTMLElement>(":focus");
    const key = focus && ["go", "file", "enter", "zip", "dl", "upload"].find((k) => focus.dataset[k]);
    const caret = focus instanceof HTMLInputElement ? focus.selectionStart : null;
    const filter = `<button class="utility" type="button" data-go="filter" aria-label="Filter files" aria-controls="filter-files" aria-expanded="${this.#filter !== undefined}" title="Filter files">${ICON.research}</button>`;
    const field = `<div class="filter-bar"${this.#filter === undefined ? " hidden" : ""}><input type="search" id="filter-files" autocomplete="off" placeholder="Filter this list" aria-label="Filter this list" value="${esc(this.#filter ?? "")}"><button type="button" class="utility" aria-label="Close filter" data-go="unfilter">${ICON.x}</button></div><div class="filter-result quiet" role="status"></div>`;
    const upload = `<button class="utility" type="button" data-upload="${esc(path)}" aria-label="Upload files to ${esc(this.where.at(-1) ?? "workspace")}" title="Upload files" ${this.#act.connected() ? "" : "disabled"}>${ICON.up}</button>`;
    let body = "";
    if (!this.where.length) {
      const dirs = Array.isArray(listing) ? listing.filter((e) => e.dir) : [];
      const all = dirs.length > 6
        ? `<button type="button" class="all-projects" data-go="all-projects" aria-controls="projects" aria-expanded="${this.#allProjects}">${this.#allProjects ? "Show less" : `View all ${dirs.length}`}</button>`
        : "";
      body += `<div class="projects-title"><h2>Projects</h2>${all}${filter}${upload}</div>${field}${dlBar()}`;
      if (listing === undefined) body += this.#act.connected() ? `<p class="quiet loading">Looking…</p>` : `<p class="quiet">Not connected</p>`;
      else if (typeof listing === "string") body += `<p class="quiet">Couldn't read your projects. ${esc(listing)}</p>`;
      else {
        const files = listing.filter((e) => !e.dir);
        if (!dirs.length) {
          body += `<div class="no-projects"><button type="button" data-go="start-project">${ICON.project}Start a project</button><p class="quiet">A project is a folder of files you and ${esc(S.name)} can work on.</p></div>`;
        } else {
          body += `<div class="covers" id="projects">${dirs.map(({ name }) => {
            const [b, f] = this.#colors.get(name)!;
            return `<div class="cover-w"><button class="cover" type="button" data-enter="${esc(name)}" data-paint="${f},${b}"><b aria-hidden="true">${ICON.project}</b><span title="${esc(name)}">${esc(name)}</span></button></div>`;
          }).join("")}</div>`;
        }
        if (files.length) body += `<div class="rows loose">${files.map((f) => this.#row(`${path}/${f.name}`, f)).join("")}</div>`;
        body += rest;
      }
      const recent = this.#act.recent();
      if (recent.length) body += `<section class="recent-files"><p class="word">Recent</p><div class="rows">${recent.map((p) => this.#row(p)).join("")}</div></section>`;
    } else {
      const project = this.where[0], trail = this.where.length > 1 ? this.where.slice(0, -1).join(" / ") : "Projects";
      const folderName = this.where.at(-1) ?? project;
      const folder = folderIcon(this.#colors.get(project) ?? colorsOf(project));
      body += `<div class="folder-nav"><button class="back" type="button" data-go="up">${ICON.back}<span title="${esc(trail)}">${esc(trail)}</span></button>
        <button class="back to-desktop" type="button" data-go="screen" title="${esc(SCREEN.title())}">${ICON.host}Computer</button></div>
        <div class="here">${folder}<span class="here-n">${esc(folderName)}</span><div class="here-acts">${filter}${upload}<button class="here-dl" type="button" data-zip="${esc(path)}" aria-label="Download ${esc(folderName)} as .zip" title="Download as .zip">${ICON.down}<span>.zip</span></button></div></div>${field}${dlBar()}`;
      if (listing === undefined) body += `<p class="quiet loading">Looking…</p>`;
      else if (typeof listing === "string") body += `<p class="quiet">Couldn't open it. ${esc(listing)}</p>`;
      else {
        body += `<div class="rows">${listing.filter((e) => e.dir).map((d) =>
          `<div class="row-w"><button class="row" type="button" data-enter="${esc(d.name)}">${folder}<span class="rn">${esc(d.name)}</span></button><button class="row-dl" type="button" data-zip="${esc(`${path}/${d.name}`)}" aria-label="Download ${esc(d.name)} as .zip" title="Download as .zip">${ICON.down}</button></div>`
        ).join("")}${listing.filter((e) => !e.dir).map((f) => this.#row(`${path}/${f.name}`, f)).join("")}</div>`;
        body += rest;
        if (!listing.length) body += `<p class="quiet">Empty</p>`;
      }
    }
    const handle = this.#act.how() || S.name;
    const [ab, af] = colorsOf(handle);
    const initial = (handle.replace(/^[^a-zA-Z0-9]+/, "")[0] ?? "I").toUpperCase();
    const curModelLabel = this.#act.studio?.()?.name ?? (this.#model && "own" in this.#model ? (this.#model.name ?? "Your model") : this.#model && "trial" in this.#model ? "Trial model" : "");
    html(this.faces.open, `<div class="scrollpart"><div class="inner">${this.where.length ? "" : this.#screenCard()}${body}</div></div>
      <div class="foot"><button class="acct gear" type="button" data-go="account" aria-haspopup="menu" aria-expanded="${this.#menu}" aria-controls="acct-menu" aria-label="${esc(handle)}, account menu" title="${esc(handle)}"><span class="avatar" data-paint="${esc(`${af},${ab}`)}" aria-hidden="true">${esc(initial)}</span><span class="acct-t"><b class="addr">${esc(handle)}</b></span><span class="acct-i" aria-hidden="true">${ICON.prev}</span></button>
        <button type="button" class="utility pref-shortcut" data-go="prefs" title="Settings" aria-label="Settings"><svg viewBox="0 0 20 20"><path d="M3 6h3m4 0h7M3 14h7m4 0h3"/><circle cx="8" cy="6" r="2"/><circle cx="12" cy="14" r="2"/></svg></button>
        <div class="acct-menu" id="acct-menu" role="menu" aria-label="Account" hidden>
          <button class="am-i" type="button" role="menuitem" data-go="settings">Settings</button>
          <button class="am-i" type="button" role="menuitem" data-go="menu-model"><span>${this.hasStudio ? "Model Studio" : "Switch model"}</span>${curModelLabel ? `<span class="am-sub">${esc(curModelLabel)}</span>` : ""}</button>
          <button class="am-i" type="button" role="menuitem" data-go="menu-devices">Add a device</button>
          <div class="am-sep" role="separator"></div>
          <button class="am-i am-out" type="button" role="menuitem" data-go="menu-signout">Sign out</button>
        </div></div>`);
    // colours go on through the style object, not as markup: the page's policy allows no inline styles at all
    for (const c of this.faces.open.querySelectorAll<HTMLElement>("[data-paint]")) {
      const [f, b] = (c.dataset.paint ?? "").split(",");
      if (/^#[0-9a-f]{6}$/.test(f) && /^#[0-9a-f]{6}$/.test(b)) c.style.setProperty("--paint", `linear-gradient(150deg,${f},${b})`);
    }
    if (this.#filter || (!this.where.length && this.#colors.size > 6)) this.#filterFiles();
    face.querySelector<HTMLElement>(".scrollpart")!.scrollTop = this.#positions.get(path) ?? 0;
    if (this.#menu) this.#acctMenu(true);
    if (same && focus) {
      const selector = key ? `[data-${key}="${CSS.escape(focus.dataset[key]!)}"]` : focus.id ? `#${CSS.escape(focus.id)}` : "";
      const back = selector && face.querySelector<HTMLElement>(selector);
      if (back) {
        back.focus({ preventScroll: true });
        if (caret !== null && back instanceof HTMLInputElement) back.setSelectionRange(caret, caret);
      }
    } else if (!same && focus) {
      face.querySelector<HTMLElement>('[data-go="up"],[data-go="filter"]')?.focus({ preventScroll: true });
    }
    if (this.state === "open") this.layout();
  }

  #row(path: string, e?: Entry): string {
    const name = path.split("/").pop()!;
    const n = Number(e?.size) || 0; // the sandbox's own account of the file: a number, whatever it sent
    const size = n > 0 ? `<span class="meta">${formatSize(n)}</span>` : "";
    return `<div class="row-w"><button class="row${this.file === path ? " on" : ""}" type="button" data-file="${esc(path)}" title="${esc(path)}">${fileIcon(name)}<span class="rn">${esc(name)}</span>${e ? size : `<span class="meta">${esc(path.split("/").at(-2) ?? "")}</span>`}</button><button class="row-dl" type="button" data-dl="${esc(path)}" aria-label="Download ${esc(name)}" title="Download">${ICON.down}</button></div>`;
  }

  // ---- the workspace's screen: its desktop, live; yours to take over ----
  /** Cora uses the desktop: she is working, and its pictures come (a desktop also changes by itself: a caret, a spinner). */
  #inUse(): boolean {
    return !!this.lastShot && Date.now() - this.lastShot < 8000 && working(S.agents, "lead");
  }

  /**
   * Why the workspace's desktop is not running, in the page's own words: the desktop's service says which of two
   * reasons it is, and nothing else of what it sent is shown.
   */
  #down(): string {
    const d = this.shot?.down;
    return d === undefined ? "" : d === "install" ? SCREEN.install : SCREEN.start;
  }

  /** What more there is to say of why it is not running: one press away (its title). */
  #downWhy(): string {
    return this.shot?.down === "install" ? SCREEN.installWhy : "";
  }

  /** The one word for where the desktop stands: said on its card and its face, and never "Ready" for one that is not. */
  #standing(): string {
    return !this.#act.connected() ? "Not connected" : this.#down() ? "Not running" : this.#page() ? "Ready" : "Starting…";
  }

  /** A picture to show: the desktop as it is (not the word that it does not run). */
  #page(): boolean {
    return !!this.#picture;
  }

  #screenCard(): string {
    const on = this.#act.connected(), word = this.#standing();
    const pic = on && this.#page() ? `<img class="thumb" id="thumb" alt="" src="${esc(this.#picture)}">` : "";
    return `<button class="ready" type="button" data-go="screen" title="${SCREEN.about}">${
      // (where it stands is said once, under the picture's place: the place itself holds only the mark)
      pic ? `<div class="idle live-pic">${pic}</div>` : `<div class="idle"><div class="rdy"><span class="mark">${ICON.mark}</span></div></div>`
    }<div class="cap"><b>${esc(SCREEN.title())}</b>${on && this.#inUse() ? `<span class="live"><span class="pulse"></span>Live</span>` : `<span>${word}</span>`}</div></button>`;
  }

  /** The name changed: what is open says the new one. */
  redraw(): void {
    if (this.state === "open") this.drawOpen();
    else if (this.state === "screen") this.drawScreen();
  }

  /**
   * The connection came or went: what is open says so. Drawn again only when that changed, not at every dial of a
   * connection that is down: what a person is about to press stays the node it was.
   */
  connection(): void {
    const on = this.#act.connected();
    if (on === this.#on) return;
    this.#on = on;
    if (!on) {
      // Never show a stale desktop as live, or resume sending keystrokes after a reconnect.
      this.control = this.#giveKeys = false;
      this.shot = undefined;
      this.#picture = "";
      this.lastShot = 0;
    }
    this.redraw();
  }

  #step(i: ScreenInput): void {
    // A queued scroll or a held pointer can outlive the picture it came from.
    if (i.type !== "release" && (!this.control || !this.#act.connected() || !this.#page())) return;
    if (i.type === "take" || i.type === "down" || i.type === "up") this.#stepped = Date.now();
    this.#act.input(i);
  }

  /**
   * The box's own no to something that carried no number. In control, a moment after a step an older box may not
   * understand, say so in the page's own words rather than leaving the user pressing at nothing.
   */
  refused(text: string): void {
    if (!this.control || this.#older || text !== "the box did not understand that" || Date.now() - this.#stepped > 5000) return;
    this.#older = true;
    if (this.state === "screen") this.drawScreen();
  }

  /** A new picture of the computer: shown wherever it is on screen; the rest is drawn again only when "in use" changes. */
  frame(f: ScreenFrame): void {
    // (a new picture, not the one sent on watching, and not the first one of a desktop that was not running)
    if (this.shot && this.shot.down === undefined && f.down === undefined && f.n > this.shot.n) this.lastShot = Date.now();
    this.shot = f;
    const src = this.#picture = f.down === undefined ? picture(f) : "";
    if (!src) {
      this.lastShot = 0;
      if (this.control) {
        this.control = this.#giveKeys = false;
        this.#step({ type: "release" });
      }
    }
    for (const id of ["thumb", "shot"]) {
      const img = document.getElementById(id) as HTMLImageElement | null;
      if (img && src) img.src = src;
    }
    const again = () => {
      const used = this.#inUse(), word = this.#standing() + this.#down(), other = used !== this.#used || word !== this.#word;
      if (this.state === "open" && !this.where.length && (other || !!document.getElementById("thumb") !== this.#page())) this.drawOpen();
      if (this.state === "screen" && (other || !!document.getElementById("shot") !== this.#page())) this.drawScreen();
      this.#used = used;
      this.#word = word;
    };
    again();
    clearTimeout(this.#idle);
    this.#idle = setTimeout(again, 8100); // ("in use" lapses by itself)
  }

  screen(): void {
    this.drawScreen();
    this.setState("screen");
  }

  drawScreen(): void {
    if (this.#underPress("screen", () => this.state === "screen" && this.drawScreen())) return;
    const ctl = this.control, on = this.#act.connected(), down = on ? this.#down() : "", keys = this.#keysHere();
    const available = on && this.#page();
    const view = available
      ? `<img id="shot" class="shot${ctl ? " yours" : ""}" alt="${esc(SCREEN.title())}" tabindex="0" src="${esc(this.#picture)}">`
      : `<div class="idle"><div class="rdy"><span class="mark">${ICON.mark}</span></div></div>`;
    // (a desktop that is not running, or cannot be reached, is not offered to be taken over)
    const line = ctl
      ? `<span class="grow"><b>You’re in control.</b>${this.#older ? ` ${SCREEN.older}` : ""}</span><span class="keys-sign${keys ? " on" : ""}" id="keys-sign">${ICON.keys}<span class="ks"><span class="ks-on">${SCREEN.keysOn}</span><span class="ks-off">${SCREEN.keysOff}</span></span></span><button class="cbtn solid" type="button" data-go="handback">Give back control</button>`
      : !available ? `<span class="grow" id="shot-where"${down && this.#downWhy() ? ` title="${esc(this.#downWhy())}"` : ""}>${esc(down || this.#standing())}</span>`
      : `${this.#inUse() ? '<span class="pulse"></span>' : ""}<span class="grow" id="shot-where"${this.#inUse() ? "" : ` title="${esc(SCREEN.about)}"`}>${esc(this.#inUse() ? SCREEN.using(S.name) : SCREEN.title())}</span>` +
        `<button class="cbtn${this.#inUse() ? " solid" : ""}" type="button" data-go="takeover">Take control</button>${
          this.#inUse() ? `<button class="cbtn" type="button" data-go="stoplead">Stop task</button>` : ""
        }`;
    const size = `<button class="cbtn ghost sq" type="button" data-go="big" aria-label="${this.#big ? "Make the screen smaller" : "Fill the window with the screen"}" title="${this.#big ? "Smaller" : "Fill the window"}">${this.#big ? ICON.narrow : ICON.wide}</button>`;
    html(this.faces.screen, `<div class="scrollpart"><div class="inner"><div class="screen${ctl ? " held" : ""}${ctl && keys ? " keys" : ""}" id="screen">${view}</div>
      <div class="cstat">${line}${size}</div><button class="back" type="button" data-go="open">${ICON.back}<span>${esc(this.where.at(-1) ?? "Your projects")}</span></button></div></div>`);
    const img = document.getElementById("shot");
    if (img && ctl) this.#controls(img as HTMLImageElement, keys);
    if (this.state === "screen") this.layout();
  }

  #fitShot(w: number): void {
    const s = document.getElementById("screen");
    if (!s) return;
    const ratio = (this.shot?.h ?? 800) / (this.shot?.w ?? 1280);
    // (filling the window, the picture is as large as both its width and the window's height allow, and centred)
    const fit = this.#big ? Math.min(w - 24, Math.max(96, $("app").clientHeight - 40 - 48 - 74) / ratio) : w - 24;
    s.style.width = this.#big ? `${Math.round(fit)}px` : "";
    s.style.height = `${Math.round(fit * ratio)}px`;
  }

  /**
   * Whether the picture drawn now takes the keyboard: on the person's Take over, and where the picture it replaces had
   * it. Never by itself: a redraw (Cora's state changed, a new picture came) takes nothing from wherever the person's
   * keys are now, a secret's card among them.
   */
  #keysHere(): boolean {
    const given = this.#giveKeys;
    this.#giveKeys = false;
    return given || document.activeElement?.id === "shot";
  }

  /**
   * In control: your mouse, scrolls and keys go to the desktop, at its own coordinates: a press and a release each (so a
   * drag is a drag), any of the three buttons, keys held together (on a Mac, Command is the desktop's Control), and
   * what you paste is typed. Every key but one: Escape leaves the picture (to "Hand back"), so that a keyboard is never
   * held in it. The keyboard comes to the picture on Take over and by a press in it (`given`: this picture is the
   * one Take over drew, or replaces one that had it), and never by a redraw.
   */
  #controls(img: HTMLImageElement, given: boolean): void {
    const at = (e: MouseEvent) => {
      const r = img.getBoundingClientRect(), f = this.shot ?? { w: 1280, h: 800 };
      const x = Math.round((e.clientX - r.left) / r.width * f.w), y = Math.round((e.clientY - r.top) / r.height * f.h);
      return { x: Math.max(0, Math.min(f.w - 1, x)), y: Math.max(0, Math.min(f.h - 1, y)) };
    };
    const button = (e: MouseEvent) => (e.button === 1 ? 2 : e.button === 2 ? 3 : 1) as 1 | 2 | 3;
    // Releasing the left button in the same place sends one click. Dragging sends the press, moves and release.
    // Other buttons send their own press and release.
    let held = 0, moved = 0, left: { x: number; y: number; cx: number; cy: number; dragging: boolean } | undefined;
    img.addEventListener("mousedown", (e) => {
      if (!e.isTrusted) return;
      e.preventDefault();
      img.focus();
      if (button(e) === 1) return void (left = { ...at(e), cx: e.clientX, cy: e.clientY, dragging: false });
      held++;
      this.#step({ type: "down", ...at(e), button: button(e) });
    });
    img.addEventListener("mouseup", (e) => {
      if (!e.isTrusted) return;
      if (button(e) !== 1) return void (held = Math.max(0, held - 1), this.#step({ type: "up", ...at(e), button: button(e) }));
      const was = left;
      left = undefined;
      if (!was) return;
      this.#step(was.dragging ? { type: "up", ...at(e), button: 1 } : { type: "click", x: was.x, y: was.y });
    });
    img.addEventListener("mousemove", (e) => {
      if (!e.isTrusted) return;
      if (left && !left.dragging && Math.hypot(e.clientX - left.cx, e.clientY - left.cy) > 4) {
        left.dragging = true;
        this.#step({ type: "down", x: left.x, y: left.y, button: 1 });
      }
      // (a drag is followed closely; a pointer that only passes over, now and then, for what shows on hovering)
      const dragging = held || left?.dragging;
      if (Date.now() - moved < (dragging ? 40 : 150) || (left && !left.dragging)) return;
      moved = Date.now();
      this.#step({ type: "move", ...at(e) });
    });
    // (where the keyboard goes is never in doubt: lit, and said on the picture, while the desktop has it)
    // (the sign keeps its size, whichever it says: nothing beside it moves under a pointer that is pressing Hand back)
    const keys = (on: boolean) => {
      document.getElementById("screen")?.classList.toggle("keys", on);
      document.getElementById("keys-sign")?.classList.toggle("on", on);
    };
    img.addEventListener("focus", () => keys(true));
    img.addEventListener("blur", () => keys(false));
    img.addEventListener("contextmenu", (e) => e.preventDefault());
    img.addEventListener("dragstart", (e) => e.preventDefault());
    // The wheel goes in whole notches (100 each, as the desktop counts them): what a trackpad gives in small steps is
    // added up, at most once a frame, and what is left of a notch waits for the next (a new gesture starts anew).
    let wheel = 0, wheeled = 0, waiting = false, where = { x: 0, y: 0 };
    img.addEventListener("wheel", (e) => {
      e.preventDefault();
      if (!e.isTrusted) return;
      if (Date.now() - wheeled > 600) wheel = 0;
      wheeled = Date.now();
      wheel += e.deltaY * (e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1);
      where = at(e);
      if (waiting) return;
      waiting = true;
      requestAnimationFrame(() => {
        waiting = false;
        const notches = Math.trunc(wheel / 100);
        if (!notches) return;
        wheel -= notches * 100;
        this.#step({ type: "scroll", ...where, dy: notches * 100 });
      });
    }, { passive: false });
    img.addEventListener("paste", (e) => {
      const text = e.clipboardData?.getData("text/plain") ?? "";
      e.preventDefault();
      if (e.isTrusted && text) this.#step({ type: "text", text: text.slice(0, 4096) });
    });
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    img.addEventListener("keydown", (e) => {
      if (!e.isTrusted || ["Control", "Shift", "Alt", "Meta", "AltGraph", "CapsLock"].includes(e.key)) return;
      if (e.key === "Escape") return void (e.preventDefault(), this.faces.screen.querySelector<HTMLElement>('[data-go="handback"]')?.focus());
      // (Command+V on a Mac, Control+V elsewhere, is the paste above: the text is typed, and no key is sent)
      if ((mac ? e.metaKey : e.ctrlKey) && e.key.toLowerCase() === "v") return;
      e.preventDefault();
      const ctrl = mac ? e.metaKey || e.ctrlKey : e.ctrlKey, held = [ctrl && "Control", e.altKey && "Alt"].filter(Boolean);
      // A character is typed as that character: on its own, and when the keyboard made it with AltGr (which Windows
      // gives as Control and Alt: a character that is not the key's own letter or digit) or a Mac's Option. With
      // Control or Alt on a key's own letter, or a key by its name, it is the key.
      const single = [...e.key].length === 1, own = /^Key([A-Z])$/.exec(e.code)?.[1].toLowerCase() ?? /^Digit([0-9])$/.exec(e.code)?.[1];
      const made = e.getModifierState?.("AltGraph") || (!mac && e.ctrlKey && e.altKey && !e.metaKey && e.key.toLowerCase() !== own) ||
        (mac && e.altKey && !e.metaKey && !e.ctrlKey);
      if (single && (!held.length || made)) return void this.#step({ type: "text", text: e.key });
      const key = [...held, e.shiftKey && e.key.length > 1 && "Shift", e.key].filter(Boolean).join("+");
      if (key.length <= 40) this.#step({ type: "key", key });
    });
    if (given) img.focus();
  }

  /** Direct drops follow the same destination as the upload button, including the workspace root. */
  currentFolder(): string | undefined {
    if (this.state === "open" && this.settings.hidden) return this.#path();
    return undefined;
  }

  /** Opens a workspace path cleanly: enters a folder if it is one, otherwise opens the file viewer. */
  async openPath(rawPath: string): Promise<void> {
    if (!this.settings.hidden) this.#prefs(false);
    const clean = rawPath.replace(/\/+$/, "") || ROOT;
    if (rawPath.endsWith("/") || clean === ROOT) {
      if (clean === ROOT) this.where = [];
      else if (clean.startsWith(`${ROOT}/`)) this.where = clean.slice(ROOT.length + 1).split("/").filter(Boolean);
      this.open();
      return;
    }
    const parent = clean.slice(0, clean.lastIndexOf("/")) || "/";
    const base = clean.split("/").pop() ?? "";
    const listed = this.#listing.get(parent);
    if (Array.isArray(listed) && listed.some((e) => e.dir && e.name === base) && clean.startsWith(`${ROOT}/`)) {
      this.where = clean.slice(ROOT.length + 1).split("/").filter(Boolean);
      this.open();
      return;
    }
    await this.openFile(clean);
  }

  /** Uploads local browser files directly into an open workspace folder and refreshes its listing. */
  async uploadFilesTo(dir: string, files: Iterable<File>): Promise<void> {
    const list = [...files];
    if (!list.length) return;
    const box = this.#act.boxId();
    const targetDir = dir.replace(/\/+$/, "");
    const saved: string[] = [], failures: string[] = [];
    for (const f of list) {
      const name = (f.name || "file").replace(/[\\/\0]/g, "_") || "file";
      if (f.size > 100 << 20) {
        failures.push(`${name} is over 100 MB.`);
        continue;
      }
      this.#dlStatus(`Uploading ${name}…`);
      try {
        const bytes = new Uint8Array(await f.arrayBuffer());
        if (box !== this.#act.boxId()) return;
        await this.#putFileBytes(targetDir, name, bytes, (sent, total) => {
          if (total > CHUNK_SIZE) this.#dlStatus(`Uploading ${name}… ${formatSize(sent)} / ${formatSize(total)}`);
        });
        if (box !== this.#act.boxId()) return;
        saved.push(name);
      } catch (e) {
        if (box !== this.#act.boxId()) return;
        failures.push(`Couldn't upload ${name}. ${this.#act.explain(e, false)}`);
        break;
      }
    }
    if (failures.length) {
      this.#dlStatus(`Uploaded ${saved.length} of ${list.length}. ${failures[0]}`, { error: true });
    } else this.#dlStatus(`Uploaded ${saved.length === 1 ? saved[0] : `${saved.length} files`}`, { autoClear: true });
    if (saved.length) await this.#list(targetDir);
  }

  async #putFileBytes(dir: string, name: string, bytes: Uint8Array, onProgress?: (sent: number, total: number) => void): Promise<string> {
    const box = this.#act.boxId();
    const ext = name.match(/\.[^.]{1,16}$/)?.[0] ?? "";
    const safe = name.length <= 120 ? name : name.slice(0, 120 - ext.length) + ext;
    for (let attempt = 0;; attempt++) {
      const path = `${dir}/${attempt ? safe.replace(/(\.[^.]*)?$/, `-${crypto.randomUUID().slice(0, 6)}$1`) : safe}`;
      try {
        let offset = 0, rev = "";
        do {
          const end = Math.min(bytes.length, offset + CHUNK_SIZE);
          const isFinal = end >= bytes.length;
          const revArg = offset === 0 ? (isFinal ? "final" : "") : (isFinal ? `${rev}:final` : rev);
          const chunk = bytes.subarray(offset, end);
          const res = await this.#act.files("put", path, encodeBase64([chunk]), revArg, undefined, offset) as { rev: string };
          if (box !== this.#act.boxId()) return path;
          rev = res.rev;
          offset = end;
          onProgress?.(offset, bytes.length);
        } while (offset < bytes.length);
        return path;
      } catch (e) {
        if (box !== this.#act.boxId() || attempt >= 3 || !/changed since/.test((e as Error).message)) throw e;
      }
    }
  }

  // ---- a file, wide and in glass, with what changed since you last looked marked ----
  // The folder breadcrumb always opens the parent. Close returns to the list (including Recent)
  // or conversation that opened the file, even after the preview has been folded away for a question.
  #closeFile(): void {
    const path = this.file, from = this.#fileFrom;
    if (from) {
      this.where = from;
      this.open();
    } else this.rest();
    if (!path) return;
    const origin = from ? this.faces.open : $("column");
    const button = [...origin.querySelectorAll<HTMLElement>(`[data-file="${CSS.escape(path)}"]`)].find((b) => b.offsetHeight);
    button?.focus({ preventScroll: true });
  }

  async openFile(path: string): Promise<void> {
    if (!path.startsWith("/")) path = `${ROOT}/${path}`;
    if (this.state !== "file") this.#fileFrom = this.state === "open" ? this.where : undefined;
    this.file = path;
    this.#text = undefined;
    this.#blob = undefined;
    const mine = ++this.#opens, current = () => mine === this.#opens && this.file === path;
    const parts = path.split("/").filter(Boolean), name = parts.at(-1)!;
    if (parts[0] === "work") this.where = parts.slice(1, -1);
    const parentPath = path.slice(0, path.lastIndexOf("/")) || "/";
    const listedParent = this.#listing.get(parentPath);
    const knownSize = Array.isArray(listedParent) ? listedParent.find((e) => !e.dir && e.name === name)?.size : undefined;
    const folder = (parts[0] === "work" ? parts.slice(1, -1) : parts.slice(0, -1)).join(" / ") || "Your projects";
    const baseTools = `<button type="button" class="vt discuss" data-go="discuss" title="Ask about this file" aria-label="Ask about this file">${ICON.ask}<span>Ask</span></button><button class="vt" type="button" data-go="copy-path" aria-label="Copy the path" title="Copy the path">${ICON.copy}</button><button class="vt" type="button" data-dl="${esc(path)}" aria-label="Download" title="Download">${ICON.down}</button>`;
    const frame = (body: string, pill = "", foot = "", tools = "") => {
      html(this.faces.file, `<div class="vh"><div class="vtitle">
          <button class="back" type="button" data-go="open" title="${esc(folder)}">${ICON.back}<span>${esc(folder)}</span></button>
          <div class="nm" title="${esc(path)}">${esc(name)}</div>
        </div>${pill}${tools}<button class="x" type="button" data-go="close-file" aria-label="Close the file" title="Close file (Esc)">${ICON.x}</button></div>
        <p class="dl-msg" id="v-dl-msg" role="status" hidden></p>
        <div class="vbody">${body}</div><div class="vfoot">${foot}</div>
        <div class="vfoot updated" role="status" hidden><span>New version available</span><span class="sp"></span><button class="btn" type="button" data-go="reload-file">View changes</button></div>`);
    };
    const binaryCard = (why: string, size?: number) => {
      const sz = size !== undefined && size > 0 ? ` (${formatSize(size)})` : "";
      frame(
        `<div class="vbin"><p class="vbin-t">${esc(name)}${esc(sz)}</p><p class="vbin-s">${esc(why)}</p><button class="cbtn solid vbin-dl" type="button" data-dl="${esc(path)}">${ICON.down}<span>Download</span></button></div>`,
        "",
        size !== undefined && size > 0 ? `<span>${esc(formatSize(size))}</span>` : "<span>Ready to download</span>",
        baseTools,
      );
    };
    frame(`<p class="quiet pad loading">Opening…</p>`);
    this.setState("file");
    const ext = (name.match(/\.([^.]+)$/)?.[1] ?? "").toLowerCase();
    // Raster images: stream binary chunks up to PREVIEW_MAX and render inline, with instant Download.
    if (RASTER.has(ext)) {
      const mime = IMAGE_MIME[ext];
      if (!mime || (knownSize !== undefined && knownSize > PREVIEW_MAX)) {
        await this.#pressOver();
        if (current()) binaryCard(knownSize && knownSize > PREVIEW_MAX ? "Image is too large to preview here." : "Download this image to view it on this device.", knownSize);
        return;
      }
      try {
        const fetched = await this.#fetchBytes(path, { maxBytes: PREVIEW_MAX });
        await this.#pressOver();
        if (!current()) return;
        if (fetched === "too-large") return binaryCard("Image is too large to preview here.", knownSize);
        this.#blob = { path, chunks: fetched.chunks, name: fetched.name };
        const src = `data:${mime};base64,${encodeBase64(fetched.chunks)}`;
        frame(`<div class="vimg"><img alt="${esc(name)}" src="${src}"></div>`, "", `<span>${esc(formatSize(fetched.size))}</span>`, baseTools);
        return;
      } catch (e) {
        await this.#pressOver();
        if (current()) frame(`<p class="quiet pad">Couldn't open it. ${esc(this.#act.explain(e, false))}</p>`);
        return;
      }
    }
    let text: string;
    try {
      text = String((await this.#act.files("read", path) as { text?: unknown })?.text ?? "");
    } catch (e) {
      await this.#pressOver();
      if (!current()) return;
      const msg = this.#act.explain(e, false);
      if (/not a file/i.test(msg) && path.startsWith(`${ROOT}/`)) {
        this.where = path.slice(ROOT.length + 1).split("/").filter(Boolean);
        this.open();
        return;
      }
      if (/too large|not text|utf-8/i.test(msg)) {
        const isLarge = /too large/i.test(msg);
        return binaryCard(isLarge ? "Too large to preview here." : "Download this file to open it on this device.", knownSize);
      }
      frame(`<p class="quiet pad">Couldn't open it. ${esc(msg)}</p>`);
      return;
    }
    // What this browser keeps of a file it showed is a mark for each line, not the text: enough to say what changed.
    const key = `lines:${this.#act.boxId()}:${path}`, lines = text.split("\n").length;
    const now = lines <= 20_000 ? await lineMarks(text) : undefined, seen = now && await store.get<string[]>(key).catch(() => undefined);
    // (drawn once no press is under way: its way back and its Close are where the press may be)
    await this.#pressOver();
    if (!current()) return;
    const { added: marks, removed } = seen && now ? lineChanges(seen, now) : { added: new Set<number>(), removed: new Map<number, number>() };
    const out = [...removed.values()].reduce((t, n) => t + n, 0);
    const said = [marks.size && `${marks.size} ${marks.size === 1 ? "line" : "lines"} changed`, out && `${out} removed`].filter(Boolean).join(", ");
    const foot = !seen ? "<span>First time you've opened it here</span>"
      : said ? `<span>${said} since you last looked</span><span class="sp"></span><button class="btn" type="button" data-go="undo">Ask ${esc(S.name)} to undo</button>`
      : "<span>No changes since you last looked</span>";
    // (its tools: the next and the previous change, where there are changes; its path, copied; the file, downloaded)
    const tools = `${said ? `<span class="vnav"><button class="vt" type="button" data-go="prev-change" aria-label="Previous change" title="Previous change">${ICON.prev}</button><button class="vt" type="button" data-go="next-change" aria-label="Next change" title="Next change">${ICON.next}</button></span>` : ""}${baseTools}`;
    const body = ext === "svg" && text.length < 2_000_000 ? `<div class="vimg"><img alt="${esc(name)}" src="data:image/svg+xml;base64,${b64(text)}"></div>`
      : fileHTML(path, text, marks, removed);
    this.#text = { path, text };
    frame(body, marks.size || out ? `<span class="pill">${[marks.size && `+${marks.size}`, out && `−${out}`].filter(Boolean).join(" ")}</span>` : "", foot, tools);
    requestAnimationFrame(() => {
      const first = this.faces.file.querySelector<HTMLElement>(".cl.add, .cl.del, .chg"), body = this.faces.file.querySelector<HTMLElement>(".vbody");
      if (first && body) body.scrollTop = Math.max(0, within(first, body) - 80);
    });
    if (now) await store.update<string[]>(key, () => now).catch(() => {});
  }

  /** Streams a file (or prepared /zip/<id>) from the workspace in 1 MiB chunks over the encrypted channel. */
  async #fetchBytes(
    path: string,
    opts: { maxBytes?: number; rev?: string; onProgress?: (loaded: number, total: number) => void } = {},
  ): Promise<{ chunks: Uint8Array[]; name: string; size: number } | "too-large"> {
    const chunks: Uint8Array[] = [];
    let offset = 0, total = 0, rev = opts.rev, name = path.split("/").pop() || "file";
    for (;;) {
      const res = await this.#act.files("chunk", path, undefined, rev, undefined, offset, CHUNK_SIZE) as {
        data: string; size: number; offset: number; rev: string; done: boolean; name: string;
      };
      if (opts.maxBytes !== undefined && res.size > opts.maxBytes) return "too-large";
      total = res.size;
      rev = res.rev;
      name = res.name || name;
      const piece = res.data ? decodeBase64(res.data) : new Uint8Array(0);
      if (piece.length) chunks.push(piece);
      offset += piece.length;
      opts.onProgress?.(offset, total);
      if (res.done || piece.length === 0) break;
    }
    return { chunks, name, size: total };
  }

  #saveBlob(parts: BlobPart[], name: string, type = "application/octet-stream"): void {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(parts, { type }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  }

  #dlStatus(msg: string, opts: { error?: boolean; inFile?: boolean; autoClear?: boolean } = {}): void {
    clearTimeout(this.#dlTimer);
    this.#dlMsg = msg ? { text: msg, error: opts.error, inFile: opts.inFile } : undefined;
    const elMsg = (opts.inFile ? this.faces.file.querySelector<HTMLElement>("#v-dl-msg") : null) ??
      this.faces.open.querySelector<HTMLElement>("#dl-msg") ??
      this.faces.file.querySelector<HTMLElement>("#v-dl-msg");
    if (elMsg) {
      elMsg.textContent = msg;
      elMsg.classList.toggle("err", !!opts.error);
      elMsg.hidden = !msg;
    }
    if (msg && opts.autoClear) {
      this.#dlTimer = setTimeout(() => {
        if (this.#dlMsg?.text === msg) this.#dlMsg = undefined;
        const cur = (opts.inFile ? this.faces.file.querySelector<HTMLElement>("#v-dl-msg") : null) ??
          this.faces.open.querySelector<HTMLElement>("#dl-msg") ??
          this.faces.file.querySelector<HTMLElement>("#v-dl-msg");
        if (cur && cur.textContent === msg) cur.hidden = true;
      }, 2800);
    }
  }

  async #downloadFile(path: string, trigger?: HTMLElement): Promise<void> {
    if (this.#downloading.has(path)) return;
    const inFile = this.state === "file" && this.file === path;
    if (inFile && this.#text?.path === path) {
      this.#saveBlob([this.#text.text], path.split("/").pop() || "file");
      if (trigger) this.#flash(trigger);
      return;
    }
    if (inFile && this.#blob?.path === path) {
      this.#saveBlob(this.#blob.chunks as BlobPart[], this.#blob.name);
      if (trigger) this.#flash(trigger);
      return;
    }
    this.#downloading.add(path);
    trigger?.setAttribute("data-busy", "1");
    const name = path.split("/").pop() || "file";
    this.#dlStatus(`Downloading ${name}…`, { inFile });
    try {
      const res = await this.#fetchBytes(path, {
        onProgress: (loaded, total) => {
          if (total > CHUNK_SIZE) this.#dlStatus(`Downloading ${name}… ${formatSize(loaded)} / ${formatSize(total)}`, { inFile });
        },
      });
      if (res === "too-large") return;
      this.#saveBlob(res.chunks as BlobPart[], res.name);
      if (trigger) this.#flash(trigger);
      this.#dlStatus(`Saved ${res.name} (${formatSize(res.size)})`, { inFile, autoClear: true });
    } catch (e) {
      this.#dlStatus(`Couldn't download ${name}. ${this.#act.explain(e, false)}`, { error: true, inFile });
    } finally {
      this.#downloading.delete(path);
      trigger?.removeAttribute("data-busy");
    }
  }

  async #downloadZip(dirPath: string, trigger?: HTMLElement): Promise<void> {
    if (this.#downloading.has(`zip:${dirPath}`)) return;
    this.#downloading.add(`zip:${dirPath}`);
    trigger?.setAttribute("data-busy", "1");
    const label = dirPath.split("/").filter(Boolean).pop() || "archive";
    this.#dlStatus(`Zipping ${label}…`);
    try {
      const meta = await this.#act.files("zip", dirPath) as { zip: string; name: string; size: number; count: number; rev: string };
      this.#dlStatus(`Downloading ${meta.name} (${formatSize(meta.size)})…`);
      const res = await this.#fetchBytes(meta.zip, {
        rev: meta.rev,
        onProgress: (loaded, total) => {
          if (total > CHUNK_SIZE) this.#dlStatus(`Downloading ${meta.name}… ${formatSize(loaded)} / ${formatSize(total)}`);
        },
      });
      if (res === "too-large") return;
      this.#saveBlob(res.chunks as BlobPart[], meta.name, "application/zip");
      if (trigger) this.#flash(trigger);
      this.#dlStatus(`Saved ${meta.name} (${meta.count} ${meta.count === 1 ? "file" : "files"}, ${formatSize(meta.size)})`, { autoClear: true });
    } catch (e) {
      this.#dlStatus(`Couldn't zip ${label}. ${this.#act.explain(e, false)}`, { error: true });
    } finally {
      this.#downloading.delete(`zip:${dirPath}`);
      trigger?.removeAttribute("data-busy");
    }
  }

  // ---- settings: the name, the backdrop, your devices ----
  /** A confirmation can extend below the visible part of the sheet. Keep both choices in view. */
  #revealConfirmation(): void {
    this.settings.querySelector('[data-press="sure"]')?.closest(".dev-sure")?.scrollIntoView({ block: "nearest" });
  }

  /** The settings, at one device's removal (a line in the conversation leads here). */
  askRemove(id: string): void {
    setTimeout(() => {
      this.#sure = id;
      this.openPreferences();
      this.#revealConfirmation();
    });
  }

  /** Settings, at one device's line with its Details open (a device's "Review" in the conversation leads here). */
  showDevice(id: string): void {
    setTimeout(() => {
      this.#det.add(`dev:${id}`);
      this.openPreferences();
      this.settings.querySelector(`[data-detof="dev:${CSS.escape(id)}"]`)?.closest(".dev-row")?.scrollIntoView({ block: "nearest" });
    });
  }

  /** The last model state read from the Door (used by the inline /model picker and account menu). */
  modelNow(): ModelSaid | undefined {
    return this.#model;
  }

  /** Updates the subtle active-model hint in the account menu without rebuilding the open face or disturbing focus. */
  #syncMenuModel(): void {
    const btn = this.faces.open.querySelector<HTMLElement>('[data-go="menu-model"]');
    if (!btn) return;
    if (btn.firstElementChild) btn.firstElementChild.textContent = this.hasStudio ? "Model Studio" : "Switch model";
    const label = this.#act.studio?.()?.name ?? (this.#model && "own" in this.#model ? (this.#model.name ?? "Your model") : this.#model && "trial" in this.#model ? "Trial model" : "");
    let sub = btn.querySelector<HTMLElement>(".am-sub");
    if (!label) return void sub?.remove();
    if (!sub) {
      sub = document.createElement("span");
      sub.className = "am-sub";
      btn.append(sub);
    }
    sub.textContent = label;
  }

  /** Refreshes the Door's model state even when Settings are closed (e.g. after `/model` switch). */
  async refreshModel(): Promise<ModelSaid | undefined> {
    if (!this.#act.connected()) return this.#model;
    const box = this.#act.boxId();
    try {
      const l = await this.#act.secrets();
      if (box !== this.#act.boxId()) return;
      this.#secrets = l.secrets;
      this.#vault = l.vault;
      if (JSON.stringify(l.model) !== JSON.stringify(this.#model)) {
        this.#modelSaid = undefined;
        this.#quickPick = undefined;
      }
      this.#model = l.model;
      this.#act.onModel?.(l.model);
      if (!this.settings.hidden) this.drawSecrets();
      else if (this.state === "open") this.#syncMenuModel();
    } catch { /* offline or locked */ }
    return this.#model;
  }

  /** Probes the currently active custom endpoint once so Settings can offer an instant model dropdown. */
  async #probeOwn(url: string): Promise<void> {
    if (!this.#act.connected()) return;
    if (this.#endpointModels?.url === url && (this.#endpointModels.loading || this.#endpointModels.models.length || this.#endpointModels.wants)) return;
    this.#endpointModels = { url, as: this.#model && "own" in this.#model ? (this.#model.as ?? "public") : "public", models: [], loading: true };
    try {
      const r = await this.#act.lookModel({ url });
      if (this.#endpointModels?.url !== url) return;
      if (r.refused !== undefined) {
        this.#endpointModels = { url, as: this.#endpointModels.as, models: [], loading: false };
      } else {
        const models = r.models ?? [];
        const as = r.as ?? this.#endpointModels.as;
        this.#endpointModels = { url, as, models, wants: r.wants === true, loading: false };
        // If the server form is open for this same URL and not yet looked, populate its model list immediately.
        if (this.#modelForm && this.#modelForm.url.replace(/\/+$/, "") === url && !this.#modelForm.looked && models.length) {
          const curName = this.#model && "own" in this.#model && this.#model.own === url ? this.#model.name : undefined;
          const picked = curName && models.some((x) => x.id === curName) ? curName : models[0]?.id;
          Object.assign(this.#modelForm, { looked: url, as, wants: r.wants === true, models, name: picked });
        }
      }
    } catch {
      if (this.#endpointModels?.url === url) this.#endpointModels = { url, as: this.#endpointModels.as, models: [], loading: false };
    }
    if (!this.settings.hidden) this.drawSecrets();
  }

  get hasStudio(): boolean {
    return !!this.#act.studio?.();
  }

  studioChanged(): void {
    this.#syncMenuModel();
    if (!this.settings.hidden) this.drawSecrets();
  }

  /**
   * Settings, with the model's switcher open (what Switch opens). Nothing is
   * signed or sent by opening it: Use is the press.
   */
  switchModel(tab: "graphs" | "providers" = "graphs"): void {
    if (this.hasStudio && this.#act.openStudio) return this.#act.openStudio(tab);
    setTimeout(() => {
      const m = this.#model;
      const own = m && "own" in m ? m : undefined;
      const cached = own && this.#endpointModels?.url === own.own && !this.#endpointModels.loading && this.#endpointModels.models.length
        ? this.#endpointModels
        : undefined;
      this.#modelForm ??= {
        url: own ? own.own : "",
        key: "",
        ...(cached ? { looked: own!.own, as: cached.as, wants: cached.wants, models: cached.models, name: own!.name && cached.models.some((x) => x.id === own!.name) ? own!.name : cached.models[0]?.id } : {}),
      };
      this.openPreferences();
      this.settings.querySelector("#s-model")?.scrollIntoView({ block: "nearest" });
      this.settings.querySelector<HTMLElement>('[data-m="url"]')?.focus({ preventScroll: true });
    });
  }

  /** Open Settings cleanly (from the arrival card, a failed model card, or the account menu). */
  openPreferences(shortcut = false): void {
    // Returning from a command or chat link should leave the workspace, file and draft where they were.
    const focus = document.activeElement;
    this.#fromSettings = shortcut ? this.faces.open.querySelector<HTMLElement>('[data-go="prefs"]') ?? undefined
      : focus instanceof HTMLElement && focus !== document.body && !focus.closest(".acct-menu") ? focus : undefined;
    this.#acctMenu(false);
    if (this.state === "screen" && this.control) this.open();
    this.#prefs(true);
    this.#place();
  }

  /** Toggle the account popover menu above `.foot`. `back` returns focus to the trigger when closing by keyboard. */
  #acctMenu(open: boolean, back = false): void {
    this.#menu = open;
    const m = this.faces.open.querySelector<HTMLElement>("#acct-menu");
    const b = this.faces.open.querySelector<HTMLElement>('[data-go="account"]');
    if (!m || !b) return;
    m.hidden = !open;
    b.setAttribute("aria-expanded", String(open));
    if (open) {
      if (!this.#menuKeys) (this.#menuKeys = true, this.faces.open.addEventListener("keydown", (e) => this.#menuKey(e)));
      m.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
      if (!this.#model && this.#act.connected()) void this.refreshModel();
    } else if (back) b.focus();
  }

  #menuKey(e: KeyboardEvent): void {
    const m = this.faces.open.querySelector<HTMLElement>("#acct-menu");
    if (!m || m.hidden) return;
    if (e.key === "Escape") return (e.preventDefault(), e.stopPropagation(), this.#acctMenu(false, true));
    if (e.key === "Tab") return this.#acctMenu(false);
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const items = [...m.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : (at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  }

  /** Settings, scrolled to Add a device. */
  addDevice(): void {
    setTimeout(() => {
      this.openPreferences();
      const add = this.settings.querySelector<HTMLElement>('#s-devs [data-press="pair"]');
      (add ?? this.settings.querySelector("#s-devs"))?.scrollIntoView({ block: "nearest" });
      add?.focus();
    });
  }

  /** Settings, opening the signed two-step confirmation for signing out of this browser. */
  signOutPrompt(): void {
    setTimeout(() => {
      this.#sure = "out";
      this.openPreferences();
      const out = this.settings.querySelector<HTMLElement>("#s-out");
      out?.scrollIntoView({ block: "nearest" });
    });
  }

  /** Refresh the folder or check for edits to the text on screen. Never jump away from a passage being read. */
  refreshOpen(path?: string): void {
    if (!this.#act.connected()) return;
    if (this.state === "open") {
      const cur = this.#path();
      if (!path || path.startsWith(cur)) void this.#list(cur);
    } else if (this.state === "file" && this.#text && (!path || path === this.file)) {
      const preview = this.#text, check = ++this.#previewCheck;
      void this.#act.files("read", preview.path).then(async (res) => {
        await this.#pressOver();
        if (this.state !== "file" || preview !== this.#text || check !== this.#previewCheck) return;
        const changed = preview.text !== String((res as { text?: unknown })?.text ?? "");
        const face = this.faces.file, body = face.querySelector<HTMLElement>(".vbody")!;
        const selected = document.getSelection()?.containsNode(body, true);
        if (changed && !selected && body.scrollHeight <= body.clientHeight && !face.contains(document.activeElement)) {
          return this.openFile(preview.path);
        }
        face.querySelector<HTMLElement>(".vfoot")!.hidden = changed;
        face.querySelector<HTMLElement>(".updated")!.hidden = !changed;
        const download = face.querySelector<HTMLElement>("[data-dl]")!;
        download.title = changed ? "Download the displayed version" : "Download";
        download.setAttribute("aria-label", download.title);
      }).catch(() => {});
    }
  }

  #enrollment?: LetNote;
  #enrollmentTimer?: ReturnType<typeof setTimeout>;

  #clearEnrollment(): void {
    this.#enrollment?.token.fill(0);
    this.#enrollment = undefined;
    clearTimeout(this.#enrollmentTimer);
    this.settings.querySelector("#s-enrollment-card")?.replaceChildren();
    const input = this.settings.querySelector<HTMLInputElement>("#s-enrollment");
    if (input) input.value = "";
  }

  async reviewLetNote(text: string): Promise<void> {
    this.openPreferences();
    this.#clearEnrollment();
    const status = $("s-enrollment-status"), card = $("s-enrollment-card");
    status.textContent = "";
    let note: LetNote;
    try {
      note = decodeLetNote(text, this.#act.doorNow());
    } catch {
      status.textContent = "Paste a complete enrollment note that has not expired.";
      return;
    } finally {
      text = "";
    }
    this.#enrollment = note;
    const pub = { sign: b64Bytes(note.public.sign), agree: b64Bytes(note.public.agree) };
    if (!checkPublic(pub) || note.target !== this.#act.letTarget()) {
      this.#clearEnrollment();
      status.textContent = "This note does not match the connected workspace or has an invalid device key.";
      return;
    }
    const [fp, safety] = await Promise.all([fingerprint(pub), fpOf(pub).then(safetyCode)]);
    if (this.#enrollment !== note) return;
    const cancel = () => {
      this.#clearEnrollment();
      this.settings.querySelector<HTMLInputElement>("#s-enrollment")?.focus();
    };
    const label = note.label.replace(new RegExp(UNSEEN.source, "gu"), " ");
    html(card, `<div class="dev-sure"><strong dir="auto">Pair ${esc(label)}?</strong>
      <span>Approve only if this safety code matches the one on the new device.</span>
      <dl class="s-check"><dt>Safety code</dt><dd>${esc(safety)}</dd><dt>Fingerprint</dt><dd>${esc(fp)}</dd>
        <dt>Target</dt><dd><code class="let-target">${esc(note.target)}</code></dd></dl>
      <div class="ask-b"><button class="cbtn solid" type="button" data-approve>Approve</button><button class="cbtn ghost" type="button" data-cancel>Cancel</button></div></div>`);
    const expire = () => {
      this.#clearEnrollment();
      status.textContent = "This enrollment note expired. Ask the new device for a fresh note.";
    };
    this.#enrollmentTimer = setTimeout(expire, Math.min(note.expires - this.#act.doorNow(), 2_147_483_647));
    const approve = card.querySelector<HTMLElement>("[data-approve]")!;
    onPress(approve, `let:${b64Bytes(note.requestId)}`, {
      still: () => this.#enrollment === note && !this.settings.hidden && this.#act.letTarget() === note.target && note.expires > this.#act.doorNow(),
      stale: () => {
        this.#clearEnrollment();
        status.textContent = "The workspace or note changed. Paste the enrollment note again.";
      },
      act: (p) => {
        let text = encodeLetNote(note);
        this.#clearEnrollment();
        status.textContent = "Sending approval…";
        const submitted = this.#act.submitLetNote(p, text);
        text = "";
        void submitted.then(
          () => { status.textContent = "Approval sent."; },
          (e) => { status.textContent = this.#act.explain(e, true); },
        );
      },
    });
    card.querySelector("[data-cancel]")!.addEventListener("click", cancel);
    card.scrollIntoView({ block: "nearest" });
    approve.focus({ preventScroll: true });
  }

  /** Keep section links and the continuous scroll view in step, including when the last few sections fit together. */
  #sections(): void {
    const view = $("s-scroll");
    const tabs = [...this.settings.querySelectorAll<HTMLButtonElement>("[data-sec]")];
    const sections = [...view.querySelectorAll<HTMLElement>("[data-s]")];
    // Loading a model list above the current section can move the scroll offset while it stays at the end.
    const position = () => view.scrollTop + view.clientHeight >= view.scrollHeight - 1 ? "end" : view.scrollTop;
    let chosen = 0, destination = position();
    const mark = (index: number) => {
      for (const tab of tabs) tab.removeAttribute("aria-current");
      sections.forEach((section, i) => section.classList.toggle("current", i === index));
      const tab = tabs[index];
      tab.setAttribute("aria-current", "location");
      tab.scrollIntoView({ block: "nearest", inline: "nearest" });
    };
    const jump = (i: number) => {
      chosen = i;
      view.scrollTop += sections[i].getBoundingClientRect().top - view.getBoundingClientRect().top;
      destination = position();
      mark(i);
    };
    tabs.forEach((tab, i) => {
      tab.addEventListener("click", () => jump(i));
      tab.addEventListener("keydown", (e) => {
        const last = tabs.length - 1;
        const next = e.key === "Home" ? 0 : e.key === "End" ? last
          : e.key === "ArrowRight" || e.key === "ArrowDown" ? (i + 1) % tabs.length
          : e.key === "ArrowLeft" || e.key === "ArrowUp" ? (i + last) % tabs.length : -1;
        if (next < 0) return;
        e.preventDefault();
        tabs[next].focus({ preventScroll: true });
        jump(next);
      });
    });
    view.addEventListener("scroll", () => {
      const at = position();
      if (at === destination) return;
      destination = at;
      const top = view.getBoundingClientRect().top + 24;
      const i = at === "end" ? sections.length - 1 : Math.max(0, sections.findLastIndex((sec) => sec.getBoundingClientRect().top <= top));
      if (i !== chosen) mark(chosen = i);
    });
    mark(0);
  }

  #place(): void {
    if (!this.settings.querySelector("#s-devs")) {
      const secs: [string, string][] = [["cora", S.name], ["devices", "Devices"], ["secrets", "Secrets"], ["look", "Appearance"], ["browser", "This browser"], ["account", "Account"]];
      html(this.settings, `<div class="s-sheet"><header class="s-head"><h2>Settings</h2><button class="x" type="button" data-go="settings-close" aria-label="Close Settings">${ICON.x}</button></header>
        <div class="s-main"><nav class="s-nav" aria-label="Sections">${secs.map(([k, n]) => `<button type="button" data-sec="${k}"${k === "cora" ? ' data-agent-name' : ""}>${esc(n)}</button>`).join("")}</nav>
        <div class="s-scroll" id="s-scroll"><div class="s-body">
        <section class="s-sec s-profile" data-s="cora"><h3 class="s-h" data-agent-name>${esc(S.name)}</h3><div class="s-group">
          <div class="s-line"><label class="s-k" for="agent-name">Name</label><input class="s-in s-inline" id="agent-name" maxlength="24" autocomplete="off" spellcheck="false" value="${esc(S.name)}"></div>
          <div class="s-line s-top"><span class="s-k">Model</span><div id="s-model"></div></div></div></section>
        <section class="s-sec" data-s="devices"><h3 class="s-h s-title">Devices</h3><div id="s-devs"><div class="s-group" id="s-device-rows"></div>
          <div class="pairing s-group s-pad"><label class="s-title" for="s-enrollment">Add a device</label>
          <form class="g-paste" id="s-enrollment-form"><input class="s-in" id="s-enrollment" type="password" placeholder="Paste the new device’s enrollment note" autocomplete="off" spellcheck="false"><button class="cbtn" type="submit">Review</button></form>
          <div id="s-enrollment-card"></div><small class="said" id="s-enrollment-status" role="status"></small></div></div></section>
        <section class="s-sec" data-s="secrets"><h3 class="s-h s-title">Secrets</h3><div class="s-group" id="s-secrets"></div></section>
        <section class="s-sec s-themes" data-s="look"><h3 class="s-h s-title">Appearance</h3>
          <div class="swatches" role="group" aria-label="Theme">
            <button type="button" data-theme="sky"><span class="sample" aria-hidden="true"><i></i><i></i></span>Sky</button>
            <button type="button" data-theme="places"><span class="sample" aria-hidden="true"><i></i><i></i></span>Places</button>
            <button type="button" data-theme="horizon"><span class="sample" aria-hidden="true"><i></i><i></i></span>Horizon</button>
          </div>
          <div class="modes" role="group" aria-label="Color mode">
            <button type="button" data-mode="system" title="Follow your device’s appearance">${ICON.host}System</button>
            <button type="button" data-mode="light"><svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="4"/><path d="M10 1v2m0 14v2M1 10h2m14 0h2M3.6 3.6 5 5m10 10 1.4 1.4m0-12.8L15 5M5 15l-1.4 1.4"/></svg>Light</button>
            <button type="button" data-mode="dark"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M17.6 12A7.8 7.8 0 0 1 8 2.4 7.8 7.8 0 1 0 17.6 12Z"/></svg>Dark</button>
          </div>
          <div class="place-picker" role="group" aria-label="Wallpaper">
            <button type="button" data-go="place-prev" aria-label="Previous wallpaper">${ICON.back}</button>
            <span class="place-title" aria-live="polite" aria-atomic="true"><span id="place-name"></span><small id="place-region"></small></span>
            <button type="button" data-go="place-next" aria-label="Next wallpaper">${ICON.back}</button>
            <button type="button" id="place-daily" data-go="place-daily" role="switch" aria-label="Change wallpaper daily">Daily<span aria-hidden="true"></span></button>
          </div>
          <a class="s-link place-credits" href="places/credits.html" target="_blank" rel="noopener noreferrer">Scene credits</a>
        </section>
        <section class="s-sec" data-s="browser"><h3 class="s-h s-title">This browser</h3><div class="s-group">${
        // (browser use is the extension's: the served page says where it is had; the extension's page, where it is had for
        // another browser, and holds the field where a pairing link is pasted)
        !EXTENSION
          ? `<p class="s-note">With the Io extension, you can let <span data-agent-name>${esc(S.name)}</span> use your open tabs and signed-in accounts in this browser. <a class="s-link" href="/extension/" target="_blank" rel="noopener">Add the extension</a></p>`
          : `<p class="s-note">When you allow access, <span data-agent-name>${esc(S.name)}</span> can use your open tabs and signed-in accounts in this browser.${
            DOMAIN ? ` <a class="s-link" href="https://${esc(GUIDE_DOMAIN)}/extension/" target="_blank" rel="noopener">Add the extension to another browser</a>` : ""
          }</p>
        <form class="g-paste s-pad" id="s-paste"><input class="s-in" id="s-link" placeholder="Paste a pairing link" aria-label="A pairing link" autocomplete="off" spellcheck="false"><button class="cbtn" type="submit">Open</button></form>
        <div><p class="s-note s-fine" id="s-own">${esc(OWN_PAGE.paste)}</p><small class="said" id="s-said"></small></div>`
      }</div></section>
        <section class="s-sec" data-s="account"><h3 class="s-h s-title">Account</h3><div class="s-group"><div class="s-line"><span class="s-k">Workspace</span><span id="s-where"></span></div><div class="s-out" id="s-out"></div></div></section>
        </div></div></div></div>`);
      syncAppearance();
      this.#sections();
      const name = $<HTMLInputElement>("agent-name");
      // A touch keyboard would cover half the sheet before a section had been chosen.
      const start = matchMedia("(max-width: 690px), (pointer: coarse)").matches
        ? this.settings.querySelector<HTMLElement>('[data-go="settings-close"]') : name;
      start?.focus({ preventScroll: true });
      name.addEventListener("blur", () => name.value = S.name);
      name.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing) name.blur();
      });
    }
    $("s-where").textContent = this.#act.how() || "This device";
    this.drawDevices();
    this.drawSecrets();
    void this.loadSecrets();
    this.layout();
  }

  /** Devices and secrets redraw independently. Only the most recent removal question can stay open. */
  #confirmRemoval(id: string, redraw: () => void): void {
    this.settings.querySelector('[data-press="sure"]')?.closest(".dev-sure")?.remove();
    this.#sure = id;
    redraw();
    this.#revealConfirmation();
  }

  /**
   * Your devices, who waits to be let in, and the link for a new one: the part of the settings that changes by
   * itself. Drawn again in place: the rest of the panel (where the person may be typing) is not touched, and the
   * place, the focus and what was typed here stay.
   */
  drawDevices(): void {
    const host = this.settings.querySelector<HTMLElement>("#s-device-rows");
    if (!host || this.settings.hidden || this.#underPress("devices", () => this.drawDevices())) return;
    const a = this.#act, live = a.connected(), off = live ? "" : " disabled", drawn = a.list(), at = $("s-scroll").scrollTop;
    const again = () => this.drawDevices(), still = () => a.connected() && a.list() === drawn;
    const note = (key: string) => this.#notes.has(key) ? `<small class="said">${esc(this.#notes.get(key))}</small>` : "";
    const act = document.activeElement as HTMLInputElement | null, at2 = act?.closest<HTMLElement>("[data-k]");
    const held = at2 && this.settings.contains(at2) ? { k: at2.dataset.k!, press: act!.dataset.press, detail: act!.dataset.det, caret: act!.tagName === "INPUT" ? act!.selectionStart : null } : undefined;
    // the question before something that cannot be taken back: a control of its own, at rest before it counts
    const sure = (key: string, ask: string, yes: string, no: string, live: boolean, signed: (p: Press) => Promise<unknown>) => {
      const row = el(`<div class="dev-sure"><span>${ask}</span><div class="ask-b"><button class="cbtn danger solid" type="button" data-press="sure"${live ? off : ""}>${yes}</button><button class="cbtn ghost" type="button">${no}</button></div></div>`);
      // (its key names the list it was drawn from: drawn again for another list, it is another control, at rest anew)
      const intent = this.#sure; // "out" at the foot of the sheet, the device ID on its own line
      onPress(row.querySelector<HTMLElement>('[data-press="sure"]')!, `sure:${key}:${drawn}`, { still: () => this.#sure === intent && (!live || still()), stale: again, act: (p) => (this.#sure = undefined, void this.#do(key, live, () => signed(p), again)) });
      row.querySelector(".ghost")!.addEventListener("click", () => (this.#sure = undefined, again()));
      return row;
    };
    /** What removing a device takes with it, in a few words (the question says it before the press). */
    const leaving = (d: Device) => {
      const r = a.removal(d.id);
      if (!r) return undefined;
      const also = [
        r.gone.length ? `This also removes ${esc(all(r.gone))}.` : "",
        r.alone.length ? `${esc(all(r.alone))} will keep access.` : "",
        r.self ? "This browser will keep its access." : "",
        r.guests.length || r.visits.length ? `Invitations and visits for ${esc(all([...r.guests, ...r.visits]))} will end.` : "",
        r.left === 0 ? "This will disconnect every device. You’ll need access to the computer running Io to pair a browser again." : "",
      ].filter(Boolean).join(" ");
      return sure(d.id, `${d.me ? "Sign out of this browser?" : `Remove ${esc(d.name)}?`} ${also}`, d.me ? "Sign out" : "Remove", d.me ? "Stay" : "Keep it", true, (p) => a.remove(p, d.id));
    };
    const rows: HTMLElement[] = [], add = (k: string, row: HTMLElement) => (row.dataset.k = k, rows.push(row), row);
    if (!live) rows.push(el(`<p class="s-off">You can add or remove devices when Io reconnects.</p>`));
    const devices = a.devices(), me = devices.find((d) => d.me);
    for (const d of devices) {
      const open = this.#det.has(`dev:${d.id}`);
      const kind = /iphone|ipad|android|mobile/i.test(d.name) ? ICON.device : ICON.host;
      const row = el(`<div class="dev-row"><div class="dev">${kind}<button class="dn" type="button" data-det="dev:${esc(d.id)}" aria-expanded="${open}" title="Device details"><span>${esc(d.name)}</span> <em>${d.me ? "This browser" : esc(d.from)}</em></button>
        <button class="s-link" type="button" data-press="remove"${off}${this.#busy.has(d.id) ? " disabled" : ""} aria-label="${d.me ? "Sign out of this browser" : `Remove ${esc(d.name)}`}">${d.me ? "Sign out" : "Remove"}</button>
        <small class="s-d" data-detof="dev:${esc(d.id)}"${open ? "" : " hidden"}>Code <span class="fp">${esc(d.fp)}</span>${d.me ? `<br>${esc(d.from)}` : ""}${
        d.me && a.promised() === false ? "<br>Clearing site data may delete this browser’s Io key. To pair it again, create a link in another connected browser." : ""
      }</small></div>${note(d.id)}</div>`);
      onPress(row.querySelector<HTMLElement>('[data-press="remove"]')!, `remove:${d.id}:${drawn}`, { still, stale: again, act: () => (this.#notes.delete(d.id), this.#confirmRemoval(d.id, again)) });
      const q = this.#sure === d.id ? leaving(d) : undefined;
      if (q) row.append(q);
      add(d.id, row);
    }
    const check = a.numbers();
    if (check) {
      // (after a setup by a note: the installer's six numbers, typed here, or that they were)
      const row = el(`<div class="dev-row">${check === "checked" ? `<small class="s-d">Computer verified with six numbers.</small>` : this.#numbers ? "" : `<button class="s-link" type="button">Check the six numbers from setup</button>`}</div>`);
      row.querySelector("button")?.addEventListener("click", () => {
        drawNumbers(this.#numbers = el(`<div class="lend"></div>`), { check: (t) => a.checkNumbers(t), leave: (p) => a.forget(p) });
        again();
        this.#numbers.querySelector("input")?.focus();
      });
      if (check !== "checked" && this.#numbers) row.append(this.#numbers);
      add("numbers", row);
    }
    for (const name of a.unconfirmed()) rows.push(el(`<div class="dev-wait"><span class="pulse"></span><span>${esc(name)} was removed here. The computer running Io hasn’t confirmed the change yet.</span></div>`));
    const opened = a.opened();
    if (opened) {
      rows.push(el(`<div class="pairing"><small>${EXTENSION ? "Paste this into Io on the new device" : "Open this on the new device"}, before ${hhmm(opened.until)}. Then copy the enrollment note from the new device and paste it below.</small><div class="plink"><input class="s-in" readonly aria-label="Pairing link" value="${esc(opened.link)}"><button class="gear" type="button" data-go="copy" aria-label="Copy the link">${ICON.copy}</button></div><small class="s-copy-status" role="status"></small></div>`));
    } else {
      const row = el(`<div class="dev-row"><button class="s-link s-add" type="button" data-press="pair"${off}${this.#busy.has("pair") ? " disabled" : ""}>${this.#busy.has("pair") ? "Creating link…" : "Create a pairing link"}</button>${note("pair")}</div>`);
      // (a link that lets a device in is made by a press, as the yes to that device will be)
      onPress(row.querySelector<HTMLElement>("button")!, "pair", { still: () => a.connected(), stale: again, act: (p) => void this.#do("pair", false, () => a.pair(p), again) });
      add("pair", row);
    }
    if (a.gone()) {
      const row = el(`<div class="dev-row"><button class="s-link" type="button" data-press="forget">Forget this connection on this browser</button>${note("forget")}</div>`);
      onPress(row.querySelector<HTMLElement>("button")!, "forget", { act: () => this.#confirmRemoval("forget", again) });
      if (this.#sure === "forget") {
        row.append(sure("forget", "Delete this browser’s connection key? It will stay in the device list until you remove it from another device.", "Forget it", "Keep it", false, (p) => a.forget(p)));
      }
      add("forget", row);
    }
    host.replaceChildren(...rows);
    // At the foot of the sheet, quiet: signing out of this browser, asked there as on its line.
    const out = this.settings.querySelector<HTMLElement>("#s-out");
    if (out) {
      const parts: HTMLElement[] = [];
      if (me) {
        const row = el(`<div class="dev-row" data-k="out"><button class="s-link s-quiet" type="button" data-press="signout"${off}${this.#busy.has(me.id) ? " disabled" : ""}>Sign out of this browser</button></div>`);
        onPress(row.querySelector<HTMLElement>("button")!, `signout:${me.id}:${drawn}`, { still, stale: again, act: () => (this.#notes.delete(me.id), this.#confirmRemoval("out", again)) });
        const q = this.#sure === "out" ? leaving(me) : undefined;
        if (q) row.append(q);
        parts.push(row);
      }
      out.replaceChildren(...parts);
    }
    $("s-scroll").scrollTop = at;
    const back = held && [...host.children, ...(out?.children ?? [])].find((r) => (r as HTMLElement).dataset.k === held.k)?.querySelector<HTMLInputElement>(held.press ? `[data-press="${held.press}"]` : held.detail ? "[data-det]" : "input");
    if (back) (back.focus({ preventScroll: true }), held!.caret !== null && back.setSelectionRange(held!.caret, held!.caret));
  }

  /**
   * The secrets the computer keeps for the agent: asked of its door whenever the settings show, and when one was
   * just kept. The list is the door's own signed word (the client takes no other), and holds no value.
   */
  async loadSecrets(go: () => Promise<{ vault?: VaultState; model?: ModelSaid; secrets: KeptSecret[] }> = () => this.#act.secrets()): Promise<void> {
    if (this.settings.hidden || !this.#act.connected()) return this.drawSecrets();
    const box = this.#act.boxId();
    try {
      const l = await go();
      if (box !== this.#act.boxId()) return;
      this.#secrets = l.secrets;
      this.#vault = l.vault;
      // (what came of the form is said until the line says the model it set: then the line says it)
      if (JSON.stringify(l.model) !== JSON.stringify(this.#model)) {
        this.#modelSaid = undefined;
        this.#quickPick = undefined;
      }
      this.#model = l.model;
      this.#act.onModel?.(l.model);
      this.#notes.delete("secrets");
      if (l.model && "own" in l.model && !this.settings.hidden) void this.#probeOwn(l.model.own);
    } catch (e) {
      this.#notes.set("secrets", this.#act.explain(e, false));
    }
    this.drawSecrets();
  }

  drawSecrets(): void {
    const host = this.settings.querySelector<HTMLElement>("#s-secrets");
    if (!host || this.settings.hidden || this.#underPress("secrets", () => this.drawSecrets())) return;
    const a = this.#act, off = a.connected() ? "" : " disabled", again = () => this.drawSecrets(), rows: HTMLElement[] = [];
    // A background model probe or a refreshed secret list can arrive mid-edit.
    const field = this.settings.querySelector<HTMLInputElement>("#s-model :focus");
    const selector = field?.dataset.m ? `[data-m="${field.dataset.m}"]`
      : field?.dataset.press ? `[data-press="${field.dataset.press}"]`
      : field?.dataset.det ? '[data-det="model"]'
      : field?.matches(".m-qsel") ? ".m-qsel" : undefined;
    const caret = field instanceof HTMLInputElement ? [field.selectionStart, field.selectionEnd] : undefined;
    const note = (key: string) => this.#notes.has(key) ? `<small class="said">${esc(this.#notes.get(key))}</small>` : "";
    for (const s of this.#secrets ?? []) {
      const key = `secret:${s.name}`, from = S.devices.get(s.device)?.name, open = this.#det.has(key);
      // (the secret the model's key was copied from, by the door's own word: removing it takes the model's key too, SPEC §18)
      const models = !!this.#model && "own" in this.#model && this.#model.secret === s.name && this.#model.key === "kept";
      const providers = a.providersUsing?.(s.name) ?? [];
      const destinations = providers.length ? new Intl.ListFormat("en").format(providers) : models ? S.name + "’s model" : "";
      // one line: its name and where it goes, and Remove; how it is sent, where it was typed and when, behind its name
      const row = el(`<div class="dev-row"><div class="dev">${ICON.key}<button class="dn" type="button" data-det="${esc(key)}" aria-expanded="${open}" title="Secret details"><span>${esc(s.name)}</span>${
        s.host ? ` <em>${esc(s.host)}</em>` : ""
      }</button><button class="s-link" type="button" data-press="remove"${off}${this.#busy.has(key) ? " disabled" : ""}>Remove</button><small class="s-d" data-detof="${esc(key)}"${open ? "" : " hidden"}>${
        scope(s)
      }<br>Entered ${new Date(s.at).toLocaleDateString([], { day: "numeric", month: "short" })} ${s.device === S.me ? "on this device" : `on ${esc(from ?? "another device")}`}.${
        destinations ? `<br>This is the API key for ${esc(destinations)}.` : ""
      }</small></div>${note(key)}</div>`);
      onPress(row.querySelector<HTMLElement>('[data-press="remove"]')!, `remove:${key}`, { still: () => a.connected(), stale: again, act: () => (this.#notes.delete(key), this.#confirmRemoval(key, again)) });
      if (this.#sure === key) {
        const sure = el(`<div class="dev-sure"><span>Remove ${esc(s.name)}?${
          destinations ? ` This also removes the API key for ${esc(destinations)}.` : ""
        } Anything that uses this secret will stop working until you enter it again.</span><div class="ask-b"><button class="cbtn danger solid" type="button" data-press="sure"${off}>Remove</button><button class="cbtn ghost" type="button">Keep it</button></div></div>`);
        onPress(sure.querySelector<HTMLElement>('[data-press="sure"]')!, `sure:${key}:${destinations}`, {
          still: () => this.#sure === key && a.connected() && JSON.stringify(a.providersUsing?.(s.name) ?? []) === JSON.stringify(providers),
          stale: again,
          act: (p) => (this.#sure = undefined, void this.#do(key, false, () => a.forgetSecret(p, s.name).then((l) => this.#secrets = l.secrets), again)),
        });
        sure.querySelector(".ghost")!.addEventListener("click", () => (this.#sure = undefined, again()));
        row.append(sure);
      }
      rows.push(row);
    }
    // (a locked list names no secret: that is no word that there are none)
    const locked = !!this.#vault && "locked" in this.#vault;
    if (!rows.length) {
      rows.push(el(`<p class="s-note">${
        this.#secrets && locked
          ? "Your secrets will appear here when another device unlocks them."
          : this.#secrets
          ? `No secrets saved. If ${esc(S.name)} needs a password or API key, you’ll see a separate field in chat.`
          : a.connected()
          ? "Loading secrets…"
          : "Connect to Io to see your secrets."
      }</p>`));
    }
    if (this.#notes.has("secrets")) rows.push(el(`<p class="s-note">${note("secrets")}</p>`));
    // The Door reports when the vault locked. Details say how to open it.
    const v = this.#vault;
    if (v && "locked" in v) {
      rows.unshift(el(`<p class="s-note s-warn">${esc(`Locked since the computer running Io started at ${hhmm(v.locked)}.`)} <button class="s-link" type="button" data-det="vault" aria-expanded="${this.#det.has("vault")}">Details</button></p>`));
      rows.splice(1, 0, el(`<p class="s-note s-d" data-detof="vault"${this.#det.has("vault") ? "" : " hidden"}>${
        esc(vaultLocked)
      }</p>`));
    }
    host.replaceChildren(...rows);
    // (and the model, on its own line, from the same list: whose it is, and who reads what the agent asks it; and Switch)
    const studio = a.studio?.();
    const modelHost = this.settings.querySelector<HTMLElement>("#s-model");
    if (studio && modelHost) {
      const focus = field?.id === "open-studio";
      const row = el(`<div class="gs-entry"><span><b dir="auto">${esc(studio.name)}</b>
        <small>${esc(studio.summary)}</small></span>
        <button type="button" class="s-link" id="open-studio" aria-haspopup="dialog" aria-controls="studio"${off}>Model Studio${ICON.next}</button><small id="gs-load-error" role="alert" hidden></small></div>`);
      modelHost.replaceChildren(row);
      const btn = row.querySelector("button")!;
      btn.onclick = () => a.openStudio?.();
      if (focus) btn.focus({ preventScroll: true });
    } else modelHost?.replaceChildren(
      this.#secrets ? this.#modelRow(off, again) : el(`<p class="s-note">${a.connected() ? "Loading model…" : "Connect to Io to see the current model."}</p>`),
    );
    if (selector) {
      const back = this.settings.querySelector<HTMLElement>(`#s-model ${selector}`);
      back?.focus({ preventScroll: true });
      if (back instanceof HTMLInputElement && caret && caret[0] !== null) back.setSelectionRange(caret[0], caret[1]);
    }
    this.layout();
  }

  /**
   * The model's line (SPEC §18): what the door's list says of it, with Change; and, once that is pressed, a small form:
   * the address, the model chosen from what that address lists, a key if it takes one (sealed here for the door
   * alone; kept in this page's memory only while the form is open), and Use; Use the trial again where the deployment
   * lends one. What the address lists is asked when Use is pressed for an address not looked at yet: one model is
   * used at once, of several the person chooses.
   */
  #modelRow(off: string, again: () => void): HTMLElement {
    const a = this.#act, m = this.#model, f = this.#modelForm, busy = this.#busy.has("model") ? " disabled" : "";
    // (who set it: one of the person's devices by its name, or the computer's own key, at the computer)
    const by = m?.set?.by, who = by === undefined ? undefined : by === S.me ? "on this device" : by === a.boxId() ? "on the computer running Io (io model)" : `on ${S.devices.get(by)?.name ?? "a device that has since been removed"}`;
    // (in front, the model and who serves it; the door's whole word of it, behind Details: the address, its key, who set it)
    const line = m ? modelLine(m, S.name, Date.now(), who) : `No model selected for ${S.name}.`;
    const short = modelShort(m), open = this.#det.has("model");
    const lends = m && "own" in m ? m.lends : undefined;
    const said = this.#notes.has("model") ? `<small class="said" role="alert">${esc(this.#notes.get("model"))}</small>` : this.#modelSaid ? `<small class="s-note" role="status">${esc(this.#modelSaid)}</small>` : "";
    const here = normalizeModelUrl;
    const urlOk = (u: string) => {
      if (!/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(u)) return false;
      try {
        const p = new URL(u);
        return !p.username && !p.password && (p.hostname === "localhost" || p.hostname.includes(".") || p.hostname.includes(":"));
      } catch {
        return false;
      }
    };
    const looked = !!f && f.looked === here(f.url), listed = looked ? f!.models : undefined;
    // (the key this very address has, in effect now: an empty field keeps it; at any other address an empty field is no key)
    const kept = (url: string) => !!m && "own" in m && m.own === here(url) && m.key === "kept";
    const keeps = !!f && kept(f.url);
    const place = looked && f!.as ? modelLocation(f!.as) : "";
    const keyHint = (saved: boolean) => saved ? "Leave blank to keep the saved API key" : "";
    const form = !f ? "" : `<form class="m-form" novalidate>
      <label class="s-title">Model server URL<input class="s-in" data-m="url" autocomplete="off" autocapitalize="off" spellcheck="false" inputmode="url" placeholder="https://api.example.com/v1" value="${esc(f.url)}"></label>${
      listed
        ? `<label class="s-title">Model<select class="s-in" data-m="name">${
          listed.map((x) => `<option value="${esc(x.id)}"${x.id === f.name ? " selected" : ""}>${esc(x.id)}${x.window ? ` (${x.window.toLocaleString("en")} tokens)` : ""}</option>`).join("")
        }</select></label>`
        : looked && f.wants
        ? `<label class="s-title">Model ID (optional)<input class="s-in" data-m="name" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Leave blank for the default model" value="${esc(f.name ?? "")}"></label>`
        : ""
    }
      <label class="s-title">API key, if required<input class="s-in" data-m="key" type="password" autocomplete="off" spellcheck="false" placeholder="${keyHint(keeps)}"></label>
      <small class="s-note" data-key-notice role="status" hidden></small>${
      place
        ? `<small class="s-note m-where">${esc(place.charAt(0).toUpperCase() + place.slice(1))}. On this server, ${esc(S.name)}'s programs can only access ${esc(apiOf(here(f.url)))}.${
          keeps && !f.key ? " A blank API key field keeps the saved key for this URL." : ""
        }</small>`
        : ""
    }
      <div class="ask-b"><button class="cbtn solid" type="button" data-press="m-use"${off}${busy}>${busy ? "Checking…" : "Use"}</button>${
      lends ? `<button class="cbtn ghost" type="button" data-press="m-trial"${off}${busy}>Use trial model</button>` : ""
    }<button class="cbtn ghost" type="button" data-press="m-cancel"${busy}>Cancel</button></div></form>`;
    const ownObj = m && "own" in m ? m : undefined;
    const ownUrl = ownObj ? ownObj.own : "";
    const ep = ownObj && this.#endpointModels?.url === ownObj.own && !this.#endpointModels.loading ? this.#endpointModels : undefined;
    const quickList = !f && ep && ep.models.length > 1 ? ep.models : undefined;
    const quickVal = quickList
      ? (this.#quickPick && quickList.some((x) => x.id === this.#quickPick) ? this.#quickPick : ownObj!.name ?? quickList[0].id)
      : undefined;
    const quickChanged = !!quickVal && quickVal !== ownObj?.name;
    const quickHtml = !quickList ? "" : `<div class="m-quick"><select class="s-in m-qsel" aria-label="Model on ${esc(hostOf(ownUrl))}">${
      quickList.map((x) => `<option value="${esc(x.id)}"${x.id === quickVal ? " selected" : ""}>${esc(x.id)}${x.window ? ` (${x.window.toLocaleString("en")} tokens)` : ""}</option>`).join("")
    }</select><button class="cbtn solid" type="button" data-press="m-quick"${off}${busy}${quickChanged ? "" : " disabled"}>Use</button></div>`;
    const row = el(`<div class="m-row" data-k="model"><p class="s-note m-line"><span class="m-now">${esc(short.text)}</span>${short.warn ? `<span class="m-warn">${esc(short.warn)}</span>` : ""}${
      f ? "" : `<button class="s-link" type="button" data-press="m-change"${off}>${m && ("own" in m || "trial" in m) ? "Switch" : "Choose"}</button>`
    }</p>${quickHtml}<p class="s-note m-more"><button class="s-link" type="button" data-det="model" aria-expanded="${open}">Details</button></p><p class="s-note s-d m-full" data-detof="model"${open ? "" : " hidden"}>${esc(line)}</p>${form}${said}</div>`);
    // With no model there is no endpoint or history to inspect.
    if (!m) row.querySelector(".m-more")?.remove();
    if (f) {
      // Keep keys out of serialized markup even while a form is redrawn.
      row.querySelector<HTMLInputElement>('[data-m="key"]')!.value = f.key;
      if (busy) for (const field of row.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-m]")) field.disabled = true;
    }
    const words = (s: string) => s.replace(new RegExp(UNSEEN.source, "gu"), " ").replace(/\s+/g, " ").trim().slice(0, 400);
    const refused = (r: ModelAnswer) => r.refused !== undefined ? (this.#notes.set("model", words(r.refused)), this.#modelSaid = undefined, true) : false;
    // (what the door says it took is in effect once the agent has finished what it is doing: the line is asked again then)
    const set = (r: ModelAnswer, what: string) => {
      if (refused(r) || !r.ok) return;
      this.#modelForm = undefined;
      this.#quickPick = undefined;
      this.#modelSaid = `${what} ${S.name} will restart with this model after the current task.`;
      for (const ms of [4_000, 20_000, 65_000]) setTimeout(() => void this.loadSecrets(), ms);
    };
    const qsel = row.querySelector<HTMLSelectElement>(".m-qsel"), qbtn = row.querySelector<HTMLElement>('[data-press="m-quick"]');
    if (qsel && qbtn && ownObj && ep) {
      qsel.addEventListener("change", () => {
        this.#quickPick = qsel.value;
        (qbtn as HTMLButtonElement).disabled = !a.connected() || this.#busy.has("model") || qsel.value === ownObj.name;
      });
      onPress(qbtn, "m-quick", {
        still: () => a.connected() && !!qsel.value && qsel.value !== ownObj.name,
        stale: again,
        act: (p) =>
          void this.#do("model", false, async () => {
            const name = qsel.value;
            set(
              await a.model(p, { url: ownObj.own, name, as: ep.as, ...(ownObj.key === "kept" ? { kept: true } : {}) }, m?.set?.n ?? 0),
              `Selected ${name} at ${hostOf(ownObj.own)}.`,
            );
          }, again),
      });
    }
    const change = row.querySelector<HTMLElement>('[data-press="m-change"]');
    if (change) {
      onPress(change, "m-change", {
        still: () => a.connected(),
        stale: again,
        act: () => {
          const cached = ownObj && this.#endpointModels?.url === ownObj.own && !this.#endpointModels.loading && this.#endpointModels.models.length
            ? this.#endpointModels
            : undefined;
          this.#modelForm = {
            url: ownUrl,
            key: "",
            ...(cached ? { looked: ownUrl, as: cached.as, wants: cached.wants, models: cached.models, name: ownObj!.name && cached.models.some((x) => x.id === ownObj!.name) ? ownObj!.name : cached.models[0]?.id } : {}),
          };
          this.#notes.delete("model");
          this.#modelSaid = undefined;
          again();
          this.settings.querySelector<HTMLElement>('[data-m="url"]')?.focus({ preventScroll: true });
          this.settings.querySelector(".m-form")?.scrollIntoView({ block: "nearest" });
        },
      });
    }
    if (!f) return row;
    row.querySelector("form.m-form")?.addEventListener("submit", (e) => e.preventDefault());
    const keyNotice = row.querySelector<HTMLElement>("[data-key-notice]")!;
    for (const input of row.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-m]")) {
      const k = input.dataset.m as "url" | "key" | "name";
      input.addEventListener(k === "name" && input.tagName === "SELECT" ? "change" : "input", () => {
        const before = here(f.url);
        f[k] = input.value;
        if (k === "key") keyNotice.hidden = true;
        // (the address as it is typed: whether an empty key field keeps the key that address has is said as it changes)
        if (k === "url") {
          const key = row.querySelector<HTMLInputElement>('[data-m="key"]')!;
          key.placeholder = keyHint(kept(f.url));
          // A typed key must never follow a change of server. As with stored keys, ignore trailing slashes.
          if (f.key && before && before !== here(f.url)) {
            f.key = key.value = "";
            keyNotice.hidden = false;
            keyNotice.textContent = "Server address changed. Re-enter the API key if needed.";
          }
          // Old model names and access information belong to the previously checked address.
          if (f.looked && f.looked !== here(f.url)) {
            row.querySelector('[data-m="name"]')?.closest("label")?.remove();
            row.querySelector(".m-where")?.remove();
            f.looked = f.as = f.name = f.wants = f.models = undefined;
          }
          this.#notes.delete("model");
          this.#modelSaid = undefined;
          row.querySelector(":scope > small")?.remove();
        }
      });
    }
    row.querySelector('[data-press="m-cancel"]')!.addEventListener("click", () => {
      this.#modelForm = undefined;
      this.#notes.delete("model");
      this.#modelSaid = undefined;
      again();
      this.settings.querySelector<HTMLElement>('[data-press="m-change"]')?.focus();
    });
    // Use is the press (SPEC §18): this device signs the statement that names the model, and seals a typed key for
    // the door and for this address in the same act. An address not looked at yet is looked at first (a look this
    // device signs, asked without the key): one model is used at once, of several the person chooses and presses again.
    onPress(row.querySelector<HTMLElement>('[data-press="m-use"]')!, "m-use", {
      still: () => a.connected() && !!f.url.trim(),
      stale: () => (this.#notes.set("model", a.connected() ? "Enter the model server URL." : "Not connected right now."), again()),
      act: (p) =>
        void this.#do("model", false, async () => {
          const url = here(f.url), key = f.key || undefined;
          if (!urlOk(url)) {
            this.#notes.set("model", "Enter an address like 192.168.1.5:8000 or https://api.example.com/v1.");
            this.#modelSaid = undefined;
            return;
          }
          if (f.looked !== url) {
            const r = await a.lookModel({ url });
            if (f !== this.#modelForm || this.settings.hidden) return;
            if (refused(r) || r.as === undefined) return;
            const curName = m && "own" in m && m.own === url ? m.name : undefined;
            const picked = curName && r.models?.some((x) => x.id === curName) ? curName : r.models?.[0]?.id;
            Object.assign(f, { url, looked: url, as: r.as, wants: r.wants === true, models: r.models, name: picked });
            const several = (r.count ?? r.models?.length ?? 0) > 1;
            if (several) return void (this.#modelSaid = `Choose one of the ${r.count ?? r.models!.length} models, then select Use.`);
            if (r.wants && !key && !kept(url)) return void (this.#modelSaid = "This server requires an API key. Enter it above, then select Use.");
          }
          const name = f.name || undefined;
          set(await a.model(p, { url, ...(name ? { name } : {}), as: f.as!, ...(key ? { key } : kept(url) ? { kept: true } : {}) }, m?.set?.n ?? 0), `Selected ${name ?? "the model"} at ${hostOf(url)}.`);
        }, again),
    });
    const trial = row.querySelector<HTMLElement>('[data-press="m-trial"]');
    if (trial) {
      onPress(trial, "m-trial", { still: () => a.connected(), stale: again, act: (p) => void this.#do("model", false, async () => set(await a.model(p, { trial: true }, m?.set?.n ?? 0), "Trial model selected."), again) });
    }
    return row;
  }

  /** Words put in the composer for the person to read, change and send themselves. */
  #draft(text: string): void {
    const input = $<HTMLTextAreaElement>("input");
    input.value = input.value.trim() ? `${input.value.trimEnd()}\n${text}` : text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    // (where the open file lies over the conversation, it steps aside so the composer can be seen)
    this.#showChat();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  /** The next (or previous) block of changes in the open file, brought to the top of its view and marked for a moment. */
  #toChange(dir: 1 | -1): void {
    const body = this.faces.file.querySelector<HTMLElement>(".vbody");
    if (!body) return;
    // (a block: a changed or removed line whose line above is not one)
    const marks = [...body.querySelectorAll<HTMLElement>(".cl.add, .cl.del, .chg")].filter((e) => {
      const p = e.previousElementSibling;
      return !p || !p.matches(".cl.add, .cl.del, .chg");
    });
    if (!marks.length) return;
    const top = body.scrollTop + 81, y = (e: HTMLElement) => within(e, body);
    const at = dir > 0 ? marks.find((e) => y(e) > top + 1) ?? marks[0] : marks.findLast((e) => y(e) < top - 1) ?? marks.at(-1)!;
    body.scrollTo({ top: Math.max(0, y(at) - 80), behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    at.classList.remove("flash");
    void at.offsetWidth;
    at.classList.add("flash");
  }

  /** A small button that did what it says: shown so for a moment. */
  async #copyPath(button: HTMLElement, path: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(path);
      this.#flash(button);
    } catch {
      if (this.state !== "file" || this.file !== path || !button.isConnected) return;
      this.#dlStatus("Select and copy the path below.", { inFile: true });
      const field = document.createElement("input");
      field.readOnly = true;
      field.setAttribute("aria-label", "File path");
      field.value = path;
      $("v-dl-msg").append(field);
      field.focus();
      field.select();
    }
  }

  #flash(b: HTMLElement): void {
    b.classList.add("done");
    setTimeout(() => b.classList.remove("done"), 1400);
  }

  /** Whether something in the open settings is half done: what a click beside them must not throw away. */
  #midForm(): boolean {
    const typed = [...this.settings.querySelectorAll<HTMLInputElement>("input:not([readonly]):not(#agent-name)")].some((i) => i.value.trim());
    return !!(this.#modelForm || this.#sure || this.#enrollment || typed);
  }

  /** Something to tell the person about a link they pasted in the settings: said there, while they are open. */
  says(text: string): boolean {
    const at = this.settings.hidden ? null : this.settings.querySelector("#s-said");
    if (at) at.textContent = text;
    return !!at;
  }

  #click(e: MouseEvent): void {
    const target = e.target as HTMLElement;
    if (this.#menu && target.isConnected && !target.closest(".foot")) this.#acctMenu(false);
    if (target === this.settings && !this.#midForm()) {
      this.#closeSettings();
      return;
    }
    const t = target.closest<HTMLElement>("[data-go],[data-enter],[data-file],[data-dl],[data-zip],[data-upload],button[data-theme],button[data-mode],[data-det]");
    if (!t || (!this.box.contains(t) && !this.settings.contains(t))) return;
    if (t.dataset.dl) return void this.#downloadFile(t.dataset.dl, t);
    if (t.dataset.zip) return void this.#downloadZip(t.dataset.zip, t);
    if (t.dataset.upload) {
      this.#uploadDir = t.dataset.upload;
      if (!this.#folderFileIn) {
        this.#folderFileIn = document.createElement("input");
        this.#folderFileIn.type = "file";
        this.#folderFileIn.multiple = true;
        this.#folderFileIn.hidden = true;
        document.body.append(this.#folderFileIn);
        this.#folderFileIn.addEventListener("change", () => {
          const files = [...this.#folderFileIn?.files ?? []];
          if (this.#folderFileIn) this.#folderFileIn.value = "";
          if (this.#uploadDir && files.length) void this.uploadFilesTo(this.#uploadDir, files);
        });
      }
      this.#folderFileIn.click();
      return;
    }
    if (t.dataset.det) {
      // (a line's Details, opened or closed in place: nothing else is drawn again)
      const k = t.dataset.det, open = !this.#det.delete(k) && !!this.#det.add(k);
      for (const d of this.settings.querySelectorAll<HTMLElement>("[data-detof]")) if (d.dataset.detof === k) d.hidden = !open;
      t.setAttribute("aria-expanded", String(open));
      return this.layout();
    }
    if (t.dataset.file) return void this.openFile(t.dataset.file);
    if (t.dataset.enter) {
      this.where = [...this.where, t.dataset.enter];
      this.drawOpen();
      return void this.#list(this.#path());
    }
    const { theme, mode } = t.dataset;
    if (theme === "sky" || theme === "places" || theme === "horizon") return chooseTheme(theme);
    if (mode === "system" || mode === "light" || mode === "dark") return chooseMode(mode);
    switch (t.dataset.go) {
      case "place-prev": return choosePlace("previous");
      case "place-next": return choosePlace("next");
      case "place-daily": return choosePlace("daily");
      case "prefs":
        this.openPreferences(true);
        return;
      case "all-projects":
        this.#allProjects = !this.#allProjects;
        t.setAttribute("aria-expanded", String(this.#allProjects));
        t.textContent = this.#allProjects ? "Show less" : `View all ${this.#colors.size}`;
        this.#filterFiles();
        return;
      case "start-project":
        this.#showChat();
        return this.#act.draft("project");
      case "filter":
      case "unfilter":
        return this.#toggleFilter();
      case "discuss":
        if (this.file) {
          this.#showChat();
          this.#act.discuss(this.file);
        }
        return;
      case "review":
        if (e.isTrusted) this.#review();
        return;
      case "copy": {
        const input = t.parentElement?.querySelector("input"), status = t.closest(".pairing")?.querySelector(".s-copy-status");
        if (!input || !status) return;
        const link = this.#act.opened()?.link;
        if (!link || link !== input.value) return this.drawDevices();
        const manual = () => {
          if (!input.isConnected) return;
          input.select();
          status.textContent = "Copy the selected link manually.";
        };
        if (!navigator.clipboard) return manual();
        return void navigator.clipboard.writeText(link).then(() => status.textContent = "Pairing link copied.", manual);
      }
      case "screen":
        return this.screen();
      case "takeover":
        if (!e.isTrusted || !this.#act.connected() || this.state !== "screen" || !this.#page()) return;
        this.control = true;
        this.#giveKeys = true; // (and the keyboard is the picture's, from this press)
        this.#step({ type: "take" }); // the desktop is yours from this press, before anything is done on it
        // (and stops nobody: while you hold it the agent neither acts on it nor sees it, and it may be waiting on its
        // own question that asked you to take it over. Stopping it is its own Stop's)
        return this.drawScreen();
      case "big":
        this.#big = !this.#big;
        this.drawScreen();
        return this.layout();
      case "handback":
        this.control = false;
        this.#step({ type: "release" }); // the desktop is the agent's again
        return this.drawScreen();
      case "stoplead":
        if (e.isTrusted) this.#act.stopLead();
        return;
      case "up":
        this.where = this.where.slice(0, -1);
        this.drawOpen();
        return void this.#list(this.#path());
      case "open":
        return this.open();
      case "close-file":
        return this.#closeFile();
      case "reload-file":
        if (this.file) void this.openFile(this.file);
        return;
      case "account":
        return this.#acctMenu(!this.#menu);
      case "settings":
        return this.openPreferences();
      case "menu-model":
        this.#acctMenu(false);
        return this.switchModel();
      case "menu-devices":
        this.#acctMenu(false);
        return this.addDevice();
      case "menu-signout":
        this.#acctMenu(false);
        return this.signOutPrompt();
      case "settings-close":
        this.#closeSettings();
        return;
      case "undo":
        // (put in the composer, to be read and changed before it is sent: never sent by this press)
        if (this.file) this.#draft(`Please undo your last change to ${JSON.stringify(this.file)}`);
        return;
      case "prev-change":
      case "next-change":
        return this.#toChange(t.dataset.go === "next-change" ? 1 : -1);
      case "copy-path":
        if (this.file) void this.#copyPath(t, this.file);
        return;
      case "download":
        if (this.file) return void this.#downloadFile(this.file, t);
        return;
    }
  }
}
