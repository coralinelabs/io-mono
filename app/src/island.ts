// Cora's island, at the window's right: a pill at rest (her name, what she is doing, her helpers' dots) that grows in
// place to the size of what it holds. Open, it holds the workspace's screen (its desktop), your projects (the
// workspace's /work), entered rather than expanded, and the files lately worked on; a file opens wide, in glass, with
// what changed since you last looked marked. At its foot, how this browser came to the workspace, and the settings:
// the name, the backdrop, your devices.
// Beside the pill, whatever runs without asking right now, with the way to end it.
// What signs here (Remove, Sign out, End now) is a control (press.ts), made for the
// device or window it was drawn for; a press counts only while the device list is the one that was drawn.
import { interactiveCSV } from "./tables.ts";
import { teamRows } from "./studio_team.ts";
import { UNSEEN } from "../../src/core/bytes.ts";
import { normalizeModelUrl } from "../../src/core/log.ts";
import type { KeptSecret, ModelSaid, VaultState } from "../../src/core/seal.ts";
import { type ModelAnswer, type ScreenFrame, type ScreenInput } from "../../src/core/wire.ts";
import { scope, vaultLocked } from "./asks.ts";
import { codeButtons, hhmm } from "./chat.ts";
import { guidePath, lang, locale, t } from "./i18n.ts";
import { transportWarning } from "./destination.ts";
import { composing } from "./ime.ts";
import { scanFile, sensitive } from "./sensitive.ts";
import { bindDesktop, changedDesktop, DesktopControl, type DesktopGrant, desktopText } from "./desktop.ts";
import {
  artifactPaths, bytesToBase64, CHUNK_SIZE, containsPath, directoryPage, filePath, formatSize, locationOf, PAGE_SIZE, parentFolder,
  Transfers, UPLOAD_MAX_BYTES, uploadFile, uploadName, type FileEntry as Entry, type FileLocation, type Directory,
} from "./files.ts";
import { avatarInitial, colorsOf, fileIcon, folderIcon, foreground, ICON, projectColors } from "./icons.ts";
import { drawTimelines, type TimedStep } from "./timelines.ts";
import { type removal, type Win, team, unlockRisk, working } from "./model.ts";
import { $, el, html, readingArea, S } from "./page.ts";
import { drawNumbers } from "./numbers.ts";
import { onPress, type Press } from "./press.ts";
import type { ModelPress } from "./session.ts";
import { chooseMode, choosePlace, chooseTheme, syncAppearance } from "./appearance.ts";
import * as store from "./store.ts";
import { EXTENSION, GUIDE_DOMAIN } from "./target.ts";
import { CLIENT_NAME } from "./client_name.ts";
import { diffRows } from "./diff.ts";
import { diffView } from "./diff_view.ts";
import { installCodeCopy } from "./code.ts";
import { artifactCarousel } from "./preview.ts";
import { PreviewHistory } from "./preview_history.ts";
import { esc, fileHTML, hostOf, lineChanges, modelLine, modelLocation } from "./text.ts";
import { apiOf } from "./asks.ts";

/** One of your devices, as the list shows it. */
export interface Device {
  id: string;
  name: string;
  me: boolean;
  canUnlock?: boolean;
  fp: string; // its fingerprint: what it shows on its own screen, and what the computer asks for
  from: string; // who let it in, and when
}

/** Keep the address selectable while the device rows refresh independently. */
export function devicesSection(address: string | undefined, agent: string): string {
  const where = address ? `<bdi id="s-address">${esc(address)}</bdi>` : t("your workspace address");
  const download = EXTENSION && GUIDE_DOMAIN
    ? ` <a class="s-link" href="https://${esc(GUIDE_DOMAIN)}${guidePath}/extension/" target="_blank" rel="noopener noreferrer">${t("Get the extension")}</a>`
    : "";
  return `<section class="s-sec" data-s="devices"><h3 class="s-h s-title">${t("Devices")}</h3><div id="s-devs">
    <div class="s-group" id="s-device-rows"></div>
    <div class="s-group"><p class="s-note">${t("In the new browser, open {app}, enter {address} and choose {action}. Confirm the check code with Terminal, another AI agent on your computer, or {name}.", {
      app: esc(CLIENT_NAME), address: where, action: `<strong>${t("Connect this browser")}</strong>`, name: `<span data-agent-name>${esc(agent)}</span>`
    })}${download}</p></div>
  </div></section>`;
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
  discuss(path: string): void;
  rename(name: string): void;
  draft(task: "agent" | "project"): void;
  connected(): boolean;
  /** Not connected for a while: the workspace may be gone for good. */
  gone(): boolean;
  recent(): string[];
  activity(): TimedStep[];
  context(agent: string): number | undefined;
  watch(on: boolean): void; // the workspace's desktop, live, while the island shows it
  input(i: ScreenInput): Promise<void | DesktopGrant>;
  stopLead(): void;
  /** Dial now: the person asked, while the connection is down. */
  retry(): void;
  boxId(): string;
  /** How this browser came to its workspace: its address, or when it joined by a link. */
  how(): string;
  /** A browser originally enrolled by link may have no saved workspace name. */
  workspaceAddress(): string | undefined;
  devices(): Device[];
  leaving?(id: string): ReadonlySet<string> | undefined;
  /** The device list as it stands (its last change): a press signs only against the list that was drawn. */
  list(): string;
  removal(id: string): ReturnType<typeof removal> | undefined;
  /** Devices removed here whose removal the workspace's door has not confirmed yet. */
  unconfirmed(): string[];
  promised(): boolean | undefined;
  /** After a setup by a note: whether the installer's six numbers were checked here, or not (yet). */
  numbers(): "open" | "closed" | "checked" | undefined;
  checkNumbers(text: string): Promise<boolean>;
  remove(p: Press, id: string): Promise<unknown>;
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
const decodeBase64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
function encodeBase64(chunks: Uint8Array[]): string {
  let total = 0;
  for (const c of chunks) total += c.length;
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) (all.set(c, at), at += c.length);
  return bytesToBase64(all);
}
/** Text as base64 (its UTF-8 bytes): a drawing in text, put in an image's address. */
const b64 = (text: string) => btoa(Array.from(new TextEncoder().encode(text), (c) => String.fromCharCode(c)).join(""));
/** Labels for the agent’s computer and its screen. */
const SCREEN = {
  title: () => t("{name}’s computer", { name: S.name }),
  /** What it is, one press away (its title): never a paragraph in front. */
  about: t("A virtual computer in Io with its own browser, terminal, and files."),
  using: (name: string) => t("{name} is working", { name }),
  install: t("Io couldn’t set up the display. Retrying…"),
  installWhy: t("Io couldn’t install the Debian packages needed to show the screen."),
  start: t("The display didn’t start. Retrying…"),
};
const all = (names: string[]) => new Intl.ListFormat(locale).format(names);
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
  if (Object.hasOwn(PROVIDERS, host)) return PROVIDERS[host];
  if (as && as !== "public") return modelLocation(as, true);
  return host.replace(/^api\./, "") || url;
}

/** The model in a few words, for its line: "deepseek-v4.1 (DeepSeek)", the trial's, and what needs the person, if anything. */
export function modelShort(m: ModelSaid | undefined, now = Date.now()): { text: string; warn?: string } {
  if (!m) return { text: t("None yet") };
  if ("own" in m) return { text: `${m.name ?? t("Your model")} (${provider(m.own, m.as)})`, warn: m.key === "missing" ? t("API key needed") : undefined };
  if (!("trial" in m)) return { text: t("None"), warn: t("Trial unavailable") };
  const text = t("Trial model from {provider}", { provider: m.trial.by });
  return m.trial.ends !== undefined && m.trial.ends <= now ? { text, warn: t("Trial ended") } : { text };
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
  #control = new DesktopControl();
  #takeTimer?: ReturnType<typeof setTimeout>;
  #pasteDialog?: HTMLDialogElement;
  #cancelPointer?: () => void;
  #actual = false;
  get control(): boolean { return this.#control.state === "confirmed"; }
  #location: FileLocation = { workspaceId: "", root: "work", segments: [] };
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
  #pages = new Map<string, Directory>();
  #word = ""; // what the screen's card last said of the desktop
  #on?: boolean; // whether there was a connection when the open island was last drawn for it
  #opens = 0; // which opening of a file is the current one
  #used = false; // whether the last picture said "in use"
  #giveKeys = false; // the person pressed Take over: the picture drawn next takes the keyboard
  #text?: { path: string; text: string; marks?: string[] }; // the open text file as it was read: what Download saves instantly
  #fileFrom?: FileLocation; // listing to return to on Close, or the conversation when opened from there
  #previewCheck = 0;
  #previews = new PreviewHistory();
  #blob?: { path: string; chunks: Uint8Array[]; name: string }; // the open binary image as it was previewed
  #transfers = new Transfers();
  #retryUpload?: { dir: string; files: File[] };
  #dlTimer?: ReturnType<typeof setTimeout>;
  #dlMsg?: { text: string; error?: boolean; inFile?: boolean };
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

  #width?: number;
  #pane = $("work-supplement");
  #saved?: { path: string; folder: FileLocation };

  #initBench() {
    const group = $("workbench");
    for (const [tab, name] of [["preview", t("Preview")], ["activity", t("Activity")], ["files", t("Files")]]) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = name;
      b.dataset.workbench = tab;
      b.onclick = () => this.showBench(tab);
      group.append(b);
    }
    group.addEventListener("keydown", (e) => {
      if (composing(e) || e.altKey || e.ctrlKey || e.metaKey) return;
      const buttons = [...group.querySelectorAll("button")], i = buttons.findIndex((b) => b === e.target);
      if (i < 0) return;
      const next = e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 :
        e.key === "ArrowLeft" ? (i + buttons.length - 1) % buttons.length :
        e.key === "ArrowRight" ? (i + 1) % buttons.length : -1;
      if (next < 0) return;
      e.preventDefault();
      buttons[next].focus({ preventScroll: true });
      buttons[next].click();
    });
    this.faces.file.addEventListener("keydown", (e) => {
      const target = e.target as HTMLElement;
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || composing(e) ||
        target.closest("input,textarea,select,[contenteditable]") || !getSelection()?.isCollapsed) return;
      const slide = e.key === "ArrowLeft" ? "prev" : e.key === "ArrowRight" ? "next" : "";
      if (!slide) return;
      const button = this.faces.file.querySelector<HTMLButtonElement>(`[data-slide="${slide}"]`);
      if (!button || this.faces.file.inert) return;
      e.preventDefault();
      if (!e.repeat) {
        button.focus({ preventScroll: true });
        button.click();
      }
    });
    const grip = $("bench-grip");
    const resize = (w: number) => {
      this.#width = Math.max(368, Math.min(innerWidth - 420, Math.round(w)));
      this.layout();
    };
    grip.onpointerdown = (e) => {
      if (e.button !== 0 || !e.isPrimary) return;
      grip.setPointerCapture(e.pointerId);
      $("app").classList.add("resizing");
    };
    grip.onpointermove = (e) => {
      if (grip.hasPointerCapture(e.pointerId)) resize(this.box.getBoundingClientRect().right - e.clientX);
    };
    grip.onlostpointercapture = () => $("app").classList.remove("resizing");
    grip.ondblclick = () => {
      this.#width = undefined;
      this.layout();
    };
    grip.onkeydown = (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey || composing(e)) return;
      if (e.key === "Home" || e.key === "End") e.preventDefault();
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        resize(this.box.offsetWidth + (e.key === "ArrowLeft" ? 32 : -32));
      } else if (e.key === "Home") resize(368);
      else if (e.key === "End") resize(innerWidth);
    };
  }

  get previews(): ReadonlyMap<string, string> {
    return this.#previews.entries;
  }

  get folders(): ReadonlyMap<string, Directory> {
    return this.#pages;
  }

  showBench(tab: string) {
    if (this.state === "rest" && this.#resume === "file" && this.file) this.setState("file");
    if (this.state !== "file" && this.state !== "open") this.open();
    if (tab === "files") {
      if (this.state === "file") {
        if (this.file && (this.#text || this.#blob)) this.#saved = { path: this.file, folder: this.#location };
        this.open();
      } else {
        this.#tab("files");
        this.drawOpen();
      }
    } else if (tab === "preview" && this.state === "open" && this.#saved) {
      this.#fileFrom = this.#location;
      this.#location = this.#saved.folder;
      this.file = this.#saved.path;
      this.setState("file");
      this.refreshOpen();
    } else this.#tab(tab);
  }

  #tab(tab: string) {
    const supplement = tab === "activity" || tab === "preview" && this.state === "open";
    this.#pane.hidden = !supplement;
    this.box.dataset.bench = tab;
    for (const b of $("workbench").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.workbench === tab));
    for (const [key, face] of Object.entries(this.faces)) {
      face.classList.toggle("on", !supplement && this.state === key);
      face.inert = supplement || this.state !== key;
    }
    if (tab === "activity") this.refreshActivity();
    else if (supplement) {
      const paths = this.#act.recent();
      html(this.#pane, `<h2>${t("Preview")}</h2><p>${t("Choose a file from Files or the conversation.")}</p>` +
        paths.map((p) => `<button type="button" data-file="${esc(p)}" class="work-file">${esc(p)}</button>`).join(""));
      if (!paths.length) {
        const browse = el(`<button type="button" class="work-file">${ICON.project}${t("Browse files")}</button>`);
        browse.onclick = () => {
          const files = $("workbench").querySelector<HTMLButtonElement>('[data-workbench="files"]')!;
          files.click();
          files.focus({ preventScroll: true });
        };
        this.#pane.append(browse);
      }
    } else this.#pane.replaceChildren();
  }

  refreshActivity(): void {
    if (this.box.dataset.bench !== "activity") return;
    drawTimelines(this.#pane, this.#act.activity(), this.#act.connected(), this.#act.context);
  }

  constructor(act: IslandActions) {
    this.#act = act;
    this.#initBench();
    html($("io-mark"), ICON.team);
    this.#editName();
    $("agent-panel").addEventListener("toggle", () => {
      if (!$("agent-panel").matches(":popover-open")) $("atwork").scrollTop = 0;
    });
    $("team-activity").textContent = t("Activity");
    $("team-activity").onclick = () => {
      $("agent-panel").hidePopover();
      if (this.state !== "file" && this.state !== "open") this.open();
      const tab = $("workbench").querySelector<HTMLButtonElement>('[data-workbench="activity"]')!;
      tab.click();
      tab.focus({ preventScroll: true });
    };
    $("add-agent").addEventListener("click", () => {
      $("agent-panel").hidePopover();
      this.showChat();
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
      if ((e.target as HTMLElement).id !== "filter-files" || composing(e)) return;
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
      if (this.state === "file") return this.setState("rest", "file");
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
      if (e.key !== "Escape" || composing(e) || e.defaultPrevented || document.querySelector("dialog[open]:not(#settings)") || document.querySelector("#agent-panel:popover-open, #scene-menu:popover-open")) return;
      // (the settings or account menu close, and the keyboard is back on the account row)
      if (!this.settings.hidden) return void (e.preventDefault(), this.#closeSettings());
      if (this.#menu) return void this.#acctMenu(false, true);
      if (!this.#pane.hidden) {
        this.#tab(this.state === "file" ? "preview" : "files");
        if (this.state === "open") this.drawOpen();
        $("workbench").querySelector<HTMLElement>('[aria-pressed=true]')?.focus();
        return;
      }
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
    const suspend = () => {
      if (this.state !== "screen" || !this.control && this.#control.state !== "requesting") return;
      this.#release();
      this.drawScreen();
    };
    addEventListener("blur", suspend);
    addEventListener("pagehide", suspend);
    document.addEventListener("visibilitychange", () => document.hidden ? suspend() : this.layout());
    if (typeof ResizeObserver === "function") new ResizeObserver(() => requestAnimationFrame(() => this.state === "rest" && this.layout())).observe($("irow"));
    this.setState("rest");
  }

  // ---- sizes: the island is as tall as what it holds; the conversation makes room beside it ----
  layout(): void {
    const W = innerWidth, H = $("app").clientHeight, phone = W <= 720, full = H - (this.#big ? 0 : phone ? 16 : 40);
    // (at rest the pill is as wide as what it says, and never wider than the window: its line gives way first)
    const cap = W - (phone ? 24 : 40);
    this.box.style.setProperty("--icap", `${cap}px`);
    let w = this.state === "rest" ? Math.min(cap, $("irow").scrollWidth + 2)
      : this.#big ? W : phone ? W - 16 : this.state === "open" ? 384 : this.state === "screen" ? Math.round(Math.min(760, Math.max(560, W * 0.46)))
      : Math.round(Math.min(720, Math.max(520, W * 0.5)));
    const adjustable = (this.state === "open" || this.state === "file") && W >= 840;
    if (adjustable) w = Math.max(368, Math.min(W - 420, this.#width ?? w));
    const grip = $("bench-grip");
    grip.hidden = !adjustable;
    grip.setAttribute("aria-valuemin", "368");
    grip.setAttribute("aria-valuemax", String(Math.max(368, W - 420)));
    grip.setAttribute("aria-valuenow", String(w));
    // Beside the conversation only while the conversation keeps a width one can read and write in: in a narrower
    // window the island lies over it, as it does on a phone.
    const over = phone || (this.state !== "rest" && W - (w + 40) < 380);
    if (over && !phone && !this.#big) w = Math.min(w, W - 40);
    this.box.style.setProperty("--iw", `${w}px`);
    if (this.state !== "rest") this.box.style.setProperty("--fw", `${w}px`); // faces keep their width while it grows
    let h = 48;
    if (this.state === "file" || this.state === "open") h = full;
    else if (this.state === "screen") {
      this.#fitShot(w);
      const inner = this.faces.screen.querySelector<HTMLElement>(".inner");
      h = this.#big ? full : Math.min(full, 48 + (inner?.offsetHeight ?? 0));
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
    if (next !== "screen" && this.state === "screen") {
      this.#release();
      this.#big = this.#actual = false;
      this.box.classList.remove("desktop-full");
    }
    if (next !== "file" && !resume) this.#opens++;
    if (watching(next) !== watching(this.state)) {
      if (!watching(next)) {
        this.shot = undefined;
        this.#picture = "";
        this.lastShot = 0;
      }
      this.#act.watch(watching(next));
    }
    if ($("agent-panel").matches(":popover-open")) $("agent-panel").hidePopover();
    this.state = next;
    this.#resume = resume;
    this.box.dataset.state = next;
    this.head.setAttribute("aria-expanded", String(next !== "rest"));
    this.#labelHead();
    if (next === "rest" && this.box.contains(document.activeElement)) this.head.focus({ preventScroll: true });
    $("workbench").hidden = next !== "open" && next !== "file";
    this.#tab(next === "open" ? "files" : next === "file" ? "preview" : "");
    if (next === "rest" && !resume) this.#saved = undefined;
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
      // A hidden sheet must not retain an API key or a pending confirmation.
      if (this.#modelForm) this.#modelForm.key = "";
      this.#modelForm = undefined;
      this.#sure = undefined;
      this.#quickPick = undefined;
      this.#numbers = undefined;
      this.settings.replaceChildren();
    }
    (this.faces.open as HTMLElement & { inert: boolean }).inert = on || this.state !== "open" || !this.#pane.hidden;
    this.layout();
  }

  /** The browser left its workspace. Do not reuse listings or previews on its next one. */
  reset(): void {
    this.rest();
    this.#lastReview = undefined;
    this.#saved = undefined;
    this.#fileFrom = undefined;
    this.#opens++;
    this.#location = { workspaceId: "", root: "work", segments: [] };
    this.#browsed = "";
    this.#filter = this.file = undefined;
    this.#retryUpload = undefined;
    this.#transfers.cancel();
    this.#positions.clear();
    this.#looking.clear();
    this.#listing.clear();
    this.#allProjects = false;
    this.#colors.clear();
    this.#pages.clear();
    this.#previews.clear();
    this.#det.clear();
    this.#numbers = undefined;
    this.#notes.clear();
    this.#dlMsg = this.#text = this.#blob = this.shot = undefined;
    this.#picture = "";
    this.lastShot = 0;
    this.#word = "";
    this.#used = false;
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
    const workspaceId = this.#act.boxId();
    if (this.#location.workspaceId !== workspaceId) this.#location = { workspaceId, root: "work", segments: [] };
    this.file = undefined;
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
      if (e.key !== "Escape" || composing(e)) return;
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
    const action = resume ? t("Return to {name}", { name: resume }) : this.state === "rest" ? t("Open sidebar") : t("Close sidebar");
    this.head.title = action;
    this.head.setAttribute("aria-label", [S.name, $("istatus").textContent, action].filter(Boolean).join(", "));
  }

  // A request can arrive in any view, even while reading a long file. Keep its shortcut out of the
  // scrolling contents. When reviewing would close a controlled desktop, say so before the press.
  #labelReview(overlay: boolean): void {
    const button = $("review"), n = this.#needs;
    button.hidden = !n;
    if (!n) return;
    const action = overlay && this.control ? t("Release & review") : t("Review");
    const label = n > 1 ? t("{action} next request ({n} pending)", { action, n }) : t("{action} pending request", { action });
    if (button.title === label) return;
    button.title = label;
    button.setAttribute("aria-label", label);
    const count = n > 1 ? `<b>${n > 99 ? "99+" : n}</b>` : "";
    html(button, `${count ? "" : ICON.ask}${esc(action)}${count}`);
  }

  // Leave a side-by-side view and its scroll position alone. Only a sheet covering chat has to
  // fold away. Returning to a desktop always means watching it, never taking control.
  showChat(): void {
    if (!$("scrim").hidden) this.setState("rest", this.state === "file" || this.state === "screen" ? this.state : undefined);
  }

  review(hash?: string): void {
    const cards = [...$("column").querySelectorAll<HTMLElement>(".ask:not(.settled)")];
    const ready = cards.filter((card) => card.querySelector("[data-press]:enabled"));
    const last = ready.findIndex((card) => card.dataset.k === this.#lastReview);
    const request = hash ? cards.find((c) => c.dataset.k === "ask:" + hash || c.dataset.k === "card:" + hash)
      : ready[last + 1] ?? ready[0] ?? cards[0];
    if (!request) return;
    this.#lastReview = request.dataset.k;
    this.showChat();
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
    $("rename").setAttribute("aria-label", t("Rename {name}", { name: S.name }));
    const st = $("istatus");
    st.textContent = status;
    const dots = $("idots");
    const slot = (on: boolean) => `<span class="dot${on ? " on" : ""}" aria-hidden="true"></span>`;
    html(dots, slot(available) + (count > 2 ? `<span class="team-count">+${count}</span>` : slot(count > 0) + slot(count > 1)));
    const who = count === 1 ? t("1 other agent") : t("{count} other agents", { count });
    const state = !available ? online ? t("{name} is getting ready", { name: S.name }) : t("{name} is offline", { name: S.name })
      : count ? t("{name} is working with {who}", { name: S.name, who }) : t("{name} is online", { name: S.name });
    const hint = !count ? t("No other agents working") : !available ? t("{who} working", { who }) : "";
    const label = [state, hint].filter(Boolean).join(". ");
    $("team-hint").textContent = label;
    dots.setAttribute("aria-label", label + ". " + t("Show agents"));
    $("team-state").textContent = state;
    $("team-copy").textContent = count ? t("You can ask for another perspective on this task.")
      : t("Ask {name} to split up a task or get a second opinion.", { name: S.name });
    $("add-agent").textContent = count ? t("Ask for another agent") : t("Ask for an agent");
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
    $("team-activity").hidden = !rows.length;
    const drawn = JSON.stringify(rows);
    if (drawn === this.#workDrawn) return;
    this.#workDrawn = drawn;
    html($("atwork"), rows.map((w) =>
      `<div class="wk${w.child ? " nested" : ""}"><span class="pulse"></span><span class="wk-t"><b dir="auto">${esc(w.name)}</b>${w.since ? `<small>${esc(w.since)}</small>` : ""}${w.count ? `<small class="wk-count">${esc(w.count)}</small>` : ""}${
        !w.doing ? "" : `<span dir="auto" title="${esc(w.doing)}">${esc(w.doing)}</span>`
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
        ? `<div class="bar-l"><span class="pulse"></span><span>${t("Ending auto-approval. Waiting for confirmation…")}</span></div>`
        : `<div class="bar-l"><span>${w.level === "sudo" ? t("All scripts, including sudo, can run without asking until {time}", { time: clock(w.until) }) : t("Scripts can run as you without asking until {time}", { time: clock(w.until) })}</span><button class="s-link" type="button" data-press="revoke"${off}${this.#busy.has(w.request) ? " disabled" : ""}>${t("End now")}</button>${
          this.#notes.has(w.request) ? `<small>${esc(this.#notes.get(w.request))}</small>` : ""
        }</div>`
    );
    const markup = rows.join("") + (door ? `<div class="bar-l quiet-l">${esc(door)}</div>` : "") +
      (down ? `<div class="bar-l quiet-l down"><span class="bar-t"><b>${esc(down.split("\n")[0])}</b>${down.includes("\n") ? `<span class="bar-sub">${esc(down.split("\n")[1])}</span>` : ""}</span><button class="cbtn" type="button" id="retry">${t("Try now")}</button></div>` : "");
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
    return filePath(this.#location);
  }

  #folderName(): string {
    return this.#location.segments.at(-1) ?? (this.#location.root === "shared" ? t("Shared") : t("Projects"));
  }

  #enter(folder: FileLocation): void {
    if (folder.workspaceId !== this.#act.boxId()) return;
    this.#location = folder;
    this.#retryUpload = undefined;
    this.#dlStatus("");
    this.open();
  }

  async #list(path: string, more = false): Promise<void> {
    if (!this.#act.connected()) return this.drawOpen();
    const workspace = this.#act.boxId(), seq = ++this.#lookup;
    const previous = more ? this.#pages.get(path) : undefined;
    if (more && (!previous?.nextOffset || this.#looking.has(path))) return;
    this.#looking.set(path, seq);
    // A stale cached listing can remain visible during a refresh, but cannot accept uploads.
    if (this.state === "open" && this.#path() === path) this.drawOpen();
    const current = () => this.#looking.get(path) === seq && workspace === this.#act.boxId();
    try {
      const raw = await this.#act.files("list", path, undefined, undefined, undefined, previous?.nextOffset ?? 0, PAGE_SIZE);
      if (!current()) return;
      const result = directoryPage(raw, previous);
      if (!result) throw new Error(t("The folder listing is incomplete. Try again."));
      this.#previews.reconcile(path, result);
      this.#pages.set(path, result);
      this.#listing.set(path, result.entries);
      if (path === ROOT) {
        const names = result.entries.filter((e) => e.dir).map((e) => e.name);
        this.#colors = projectColors(names);
        if (names.length <= 6) this.#allProjects = false;
      }
    } catch (e) {
      if (!current()) return;
      if (more) this.#dlStatus(t("Couldn’t load more files. Try again."), { error: true });
      else {
        this.#previews.invalidate(path);
        this.#pages.delete(path);
        this.#listing.set(path, this.#act.explain(e, false));
      }
    }
    this.#looking.delete(path);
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
    if (result) result.textContent = term && !count ? t("No matches in this list.") : "";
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
    const path = this.#path(), listing = this.#listing.get(path), page = this.#pages.get(path);
    const shared = this.#location.root === "shared", segments = this.#location.segments;
    const rest = page?.nextOffset
      ? `<p class="rows-more">${t("Showing {count} entries", { count: page.entries.length.toLocaleString(locale) })} <button class="s-link" data-go="load-more" type="button"${this.currentFolder() ? "" : " disabled"}>${t("Load more")}</button></p>`
      : page?.truncated ? `<p class="rows-more">${t("This computer may show only the first 5,000 entries. Update Io to see more.")}</p>` : "";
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
    const filter = `<button class="utility" type="button" data-go="filter" aria-label="${esc(t("Filter files"))}" aria-controls="filter-files" aria-expanded="${this.#filter !== undefined}" title="${esc(t("Filter files"))}">${ICON.research}</button>`;
    const field = `<div class="filter-bar"${this.#filter === undefined ? " hidden" : ""}><input type="search" id="filter-files" autocomplete="off" placeholder="${esc(t("Filter this list"))}" aria-label="${esc(t("Filter this list"))}" value="${esc(this.#filter ?? "")}"><button type="button" class="utility" aria-label="${esc(t("Close filter"))}" data-go="unfilter">${ICON.x}</button></div><div class="filter-result quiet" role="status"></div>`;
    const upload = `<button class="utility" type="button" data-upload="${esc(path)}" aria-label="${esc(t("Upload files to {folder}", { folder: path }))}" title="${t("Upload files")}"${this.currentFolder() ? "" : " disabled"}>${ICON.upload}</button>`;
    const shareNote = t("All agents can read and write here.");
    let body = "";
    if (path === ROOT) {
      const dirs = Array.isArray(listing) ? listing.filter((e) => e.dir) : [];
      const all = dirs.length > 6
        ? `<button type="button" class="all-projects" data-go="all-projects" aria-controls="projects" aria-expanded="${this.#allProjects}">${this.#allProjects ? t("Show less") : t("View all {count}", { count: dirs.length })}</button>`
        : "";
      body += `<div class="projects-title"><h2>${t("Projects")}</h2>${all}${filter}${upload}</div>${field}${dlBar()}`;
      if (listing === undefined) body += this.#act.connected() ? `<p class="quiet loading">${t("Looking…")}</p>` : `<p class="quiet">${t("Not connected")}</p>`;
      else if (typeof listing === "string") body += `<p class="quiet">${t("Couldn’t read your projects.")} ${esc(listing)}</p>`;
      else {
        const files = listing.filter((e) => !e.dir);
        if (!dirs.length) {
          body += `<div class="no-projects"><button type="button" data-go="start-project">${ICON.project}${t("Start a project")}</button><p class="quiet">${t("A project is a folder of files you and {name} can work on.", { name: esc(S.name) })}</p></div>`;
        } else {
          body += `<div class="covers" id="projects">${dirs.map(({ name }) => {
            const [b, f] = this.#colors.get(name)!;
            return `<div class="cover-w"><button class="cover" type="button" data-enter="${esc(name)}" data-paint="${f},${b}"><b aria-hidden="true">${ICON.project}</b><span title="${esc(name)}">${esc(name)}</span></button></div>`;
          }).join("")}</div>`;
        }
        if (files.length) body += `<div class="rows loose">${files.map((f) => this.#row(`${path}/${f.name}`, f)).join("")}</div>`;
        body += rest;
      }
      body += `<button class="shared-folder" type="button" data-go="shared">${ICON.team}<span><b>${t("Shared")}</b><small>${shareNote}</small></span>${ICON.back}</button>`;
      const recent = this.#act.recent();
      if (recent.length) body += `<section class="recent-files"><p class="word">${t("Recent")}</p><div class="rows">${recent.map((p) => this.#row(p)).join("")}</div></section>`;
    } else {
      const project = shared ? "shared" : segments[0], parent = parentFolder(this.#location);
      const trail = [...(parent.root === "shared" ? [t("Shared")] : []), ...parent.segments].join(" / ") || t("Projects");
      const folderName = this.#folderName();
      const folder = folderIcon(this.#colors.get(project) ?? colorsOf(project));
      body += `<div class="folder-nav"><button class="back" type="button" data-go="up">${ICON.back}<span title="${esc(trail)}">${esc(trail)}</span></button>
        <button class="back to-desktop" type="button" data-go="screen" title="${esc(SCREEN.title())}">${ICON.host}${t("Desktop")}</button></div>
        <div class="here">${folder}<span class="here-n">${esc(folderName)}</span><div class="here-acts">${filter}${upload}<button class="here-dl" type="button" data-zip="${esc(path)}" aria-label="${t("Download {name} as .zip", { name: esc(folderName) })}" title="${esc(t("Download as .zip"))}">${ICON.down}<span>.zip</span></button></div></div>${field}${dlBar()}`;
      if (shared) body += `<p class="share-note">${shareNote}</p>`;
      if (listing === undefined) body += this.#act.connected() ? `<p class="quiet loading">${t("Looking…")}</p>` : `<p class="quiet">${t("Not connected")}</p>`;
      else if (typeof listing === "string") body += `<p class="quiet">${t("Couldn’t open it.")} ${esc(listing)}</p>`;
      else {
        body += `<div class="rows">${listing.filter((e) => e.dir).map((d) =>
          `<div class="row-w"><button class="row" type="button" data-enter="${esc(d.name)}">${folder}<span class="rn">${esc(d.name)}</span></button><button class="row-dl" type="button" data-zip="${esc(`${path}/${d.name}`)}" aria-label="${t("Download {name} as .zip", { name: esc(d.name) })}" title="${esc(t("Download as .zip"))}">${ICON.down}</button></div>`
        ).join("")}${listing.filter((e) => !e.dir).map((f) => this.#row(`${path}/${f.name}`, f)).join("")}</div>`;
        body += rest;
        if (!listing.length) body += `<p class="quiet">${t("Empty")}</p>`;
      }
    }
    if (typeof listing === "string" && this.#act.connected()) body += `<button class="s-link rows-more" type="button" data-go="refresh-list">${t("Try again")}</button>`;
    if (this.#retryUpload?.dir === path) body += `<button class="cbtn retry-files" type="button" data-go="retry-files"${this.currentFolder() ? "" : " disabled"}>${t("Retry failed uploads")}</button>`;
    const handle = this.#act.how() || S.name;
    const [ab, af] = colorsOf(handle);
    const initial = avatarInitial(handle);
    const curModelLabel = this.#act.studio?.()?.name ?? (this.#model && "own" in this.#model ? (this.#model.name ?? t("Your model")) : this.#model && "trial" in this.#model ? t("Trial model") : "");
    html(this.faces.open, `<div class="scrollpart"><div class="inner">${path === ROOT ? this.#screenCard() : ""}${body}</div></div>
      <div class="foot"><button class="acct gear" type="button" data-go="account" aria-haspopup="menu" aria-expanded="${this.#menu}" aria-controls="acct-menu" aria-label="${esc(t("{name}, account menu", { name: handle }))}" title="${esc(handle)}"><span class="avatar" data-paint="${esc(`${af},${ab}`)}" aria-hidden="true">${esc(initial)}</span><span class="acct-t"><b class="addr">${esc(handle)}</b></span><span class="acct-i" aria-hidden="true">${ICON.prev}</span></button>
        <button type="button" class="utility pref-shortcut" data-go="prefs" title="${esc(t("Settings"))}" aria-label="${esc(t("Settings"))}"><svg viewBox="0 0 20 20"><path d="M3 6h3m4 0h7M3 14h7m4 0h3"/><circle cx="8" cy="6" r="2"/><circle cx="12" cy="14" r="2"/></svg></button>
        <div class="acct-menu" id="acct-menu" role="menu" aria-label="${esc(t("Account"))}" hidden>
          <button class="am-i" type="button" role="menuitem" data-go="settings">${t("Settings")}</button>
          <button class="am-i" type="button" role="menuitem" data-go="menu-model"><span>${this.hasStudio ? t("Model Studio") : t("Switch model")}</span>${curModelLabel ? `<span class="am-sub">${esc(curModelLabel)}</span>` : ""}</button>
          <button class="am-i" type="button" role="menuitem" data-go="menu-devices">${t("Devices")}</button>
          <div class="am-sep" role="separator"></div>
          <button class="am-i am-out" type="button" role="menuitem" data-go="menu-signout">${t("Sign out")}</button>
        </div></div>`);
    // colours go on through the style object, not as markup: the page's policy allows no inline styles at all
    for (const c of this.faces.open.querySelectorAll<HTMLElement>("[data-paint]")) {
      const [f, b] = (c.dataset.paint ?? "").split(",");
      if (/^#[0-9a-f]{6}$/.test(f) && /^#[0-9a-f]{6}$/.test(b)) {
        c.style.setProperty("--paint", `linear-gradient(150deg,${f},${b})`);
        c.style.setProperty("--paint-ink", foreground([f, b]));
      }
    }
    if (this.#filter || (path === ROOT && this.#colors.size > 6)) this.#filterFiles();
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
    return `<div class="row-w"><button class="row${this.file === path ? " on" : ""}" type="button" data-file="${esc(path)}" title="${esc(path)}">${fileIcon(name)}<span class="rn">${esc(name)}</span>${e ? size : `<span class="meta">${esc(path.split("/").at(-2) ?? "")}</span>`}</button><button class="row-dl" type="button" data-dl="${esc(path)}" aria-label="${t("Download {name}", { name: esc(name) })}" title="${esc(t("Download"))}">${ICON.down}</button></div>`;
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

  /** The one word for where the desktop stands: said on its card and its face, and never “Ready” for one that is not. */
  #standing(): string {
    return !this.#act.connected() ? t("Not connected") : this.#down() ? t("Not running") : this.#page() ? t("Ready") : t("Starting…");
  }

  /** A picture to show: the desktop as it is (not the word that it does not run). */
  #page(): boolean {
    return !!this.#picture;
  }

  #screenCard(): string {
    const on = this.#act.connected(), word = this.#standing();
    const pic = on && this.#page() ? `<img class="thumb" id="thumb" alt="" src="${esc(this.#picture)}">` : "";
    return `<button class="ready" type="button" data-go="screen" title="${esc(SCREEN.about)}">${
      // (where it stands is said once, under the picture's place: the place itself holds only the mark)
      pic ? `<div class="idle live-pic">${pic}</div>` : `<div class="idle"><div class="rdy"><span class="mark">${ICON.mark}</span></div></div>`
    }<div class="cap"><b>${esc(SCREEN.title())}</b>${on && this.#inUse() ? `<span class="live"><span class="pulse"></span>${t("Live")}</span>` : `<span>${word}</span>`}</div></button>`;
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
      this.#release("disconnected");
      this.#transfers.cancel();
      this.#looking.clear();
      this.#pages.clear();
      this.#previews.clear();
      this.#listing.clear();
      this.#opens++;
      this.#previewCheck++;
      this.#retryUpload = undefined;
      this.#dlStatus("");
      this.#dlStatus("", { inFile: true });
      this.shot = undefined;
      this.#picture = "";
      this.lastShot = 0;
    } else if (this.#control.state === "disconnected") this.#control.reset();
    this.redraw();
  }

  // A disconnect can invalidate the current client before the call returns a promise.
  async #desktopInput(input: ScreenInput): Promise<void | DesktopGrant> {
    return await this.#act.input(input);
  }

  #sendDesktop(input: ScreenInput): void {
    const epoch = this.#control.epoch;
    if (!this.#act.connected() || !this.control || !this.#page() || this.state !== "screen") return;
    this.#desktopInput(input).catch(() => {
      if (this.#control.active(epoch)) this.refused("desktop");
    });
  }

  #release(state: "viewing" | "refused" | "disconnected" = "viewing"): void {
    clearTimeout(this.#takeTimer);
    this.#cancelPointer?.();
    this.#cancelPointer = undefined;
    this.#giveKeys = false;
    this.#pasteDialog?.close();
    if (this.#control.reset(state) && this.#act.connected()) {
      void this.#desktopInput({ type: "release" }).catch(() => {});
    }
  }

  async #takeControl(): Promise<void> {
    if (!this.#act.connected() || this.state !== "screen" || !this.#page() || this.control || this.#control.state === "requesting") return;
    const epoch = this.#control.begin(), workspace = this.#act.boxId();
    this.drawScreen();
    this.#takeTimer = setTimeout(() => {
      if (epoch === this.#control.epoch && this.#control.state === "requesting") this.refused("desktop");
    }, 12000);
    const result = await this.#desktopInput({ type: "take" }).catch(() => undefined);
    if (workspace !== this.#act.boxId() || this.state !== "screen" || !this.#act.connected() || !this.#page()) return;
    if (!this.#control.finish(epoch, result)) return;
    clearTimeout(this.#takeTimer);
    if (this.control) this.#giveKeys = document.activeElement === document.body || this.faces.screen.contains(document.activeElement);
    else void this.#desktopInput({ type: "release" }).catch(() => {});
    this.drawScreen();
  }

  refused(text: string): void {
    if (this.state !== "screen" || (!this.control && this.#control.state !== "requesting")) return;
    // Old hosts expose only generic input refusals. Never continue to send through a failed controller.
    if (!/desktop|screen|did not understand/i.test(text) && this.control) return;
    this.#release("refused");
    this.drawScreen();
  }

  #insert(raw: string, review = false): void {
    if (!this.control || this.state !== "screen" || this.#pasteDialog?.open) return;
    const epoch = this.#control.epoch;
    const value = desktopText(raw);
    const notice = this.faces.screen.querySelector<HTMLElement>(".desktop-notice")!;
    notice.textContent = value.issue;
    if (value.issue) return this.layout();
    if (value.lines === 1 && !review) {
      if (value.text) this.#sendDesktop({ type: "text", text: value.text });
      return;
    }
    const dialog = this.#pasteDialog = document.createElement("dialog");
    dialog.className = "desktop-paste";
    dialog.setAttribute("aria-labelledby", "desktop-paste-title");
    html(dialog, `<h2 id="desktop-paste-title">${esc(t("Paste into {name}’s desktop?", { name: S.name }))}</h2>
      <p>${t("New lines can run commands in a terminal.")}</p>
      <textarea autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="${t("Text to paste")}"></textarea>
      <p role="status"></p><footer><button class="cbtn" type="button">${t("Cancel")}</button>
      <button class="cbtn solid" type="button" data-send>${t("Paste")}</button></footer>`);
    const field = dialog.querySelector("textarea")!, send = dialog.querySelector<HTMLButtonElement>("[data-send]")!;
    const check = () => {
      const value = desktopText(field.value);
      if (value.issue) field.value = "";
      send.disabled = !value.text;
      dialog.querySelector('[role="status"]')!.textContent = value.issue || t("Lines to paste: {count}", { count: value.lines });
      return value;
    };
    field.value = value.text;
    field.oninput = check;
    field.onpaste = (e) => {
      const issue = desktopText(e.clipboardData?.getData("text/plain") ?? "").issue;
      if (!issue) return;
      e.preventDefault();
      dialog.querySelector('[role="status"]')!.textContent = issue;
    };
    field.ondrop = (e) => e.preventDefault();
    check();
    dialog.querySelector("button")!.onclick = () => dialog.close();
    send.onclick = (e) => {
      const { text } = check();
      if (!e.isTrusted || !text || !this.#control.active(epoch) || !dialog.open) return;
      this.#sendDesktop({ type: "text", text });
      dialog.close();
    };
    dialog.onclose = () => {
      field.value = "";
      dialog.remove();
      if (this.#pasteDialog === dialog) this.#pasteDialog = undefined;
    };
    document.body.append(dialog);
    (value.text ? dialog.querySelector("button")! : field).autofocus = true;
    dialog.showModal();
  }

  /** A new picture of the computer: shown wherever it is on screen; the rest is drawn again only when "in use" changes. */
  frame(f: ScreenFrame): void {
    if (!this.#act.connected() || (this.state !== "open" && this.state !== "screen")) return;
    const changed = changedDesktop(this.shot, f);
    if (changed) {
      this.#release();
      this.lastShot = 0;
    } else if (this.shot && !this.shot.down && f.n > this.shot.n) this.lastShot = Date.now();
    this.shot = f;
    const src = this.#picture = f.down === undefined ? picture(f) : "";
    if (!src && !changed) this.#release();
    for (const id of ["thumb", "shot"]) {
      const img = document.getElementById(id) as HTMLImageElement | null;
      if (img && src) img.src = src;
    }
    const again = () => {
      const used = this.#inUse(), word = this.#standing() + this.#down(), other = used !== this.#used || word !== this.#word;
      if (this.state === "open" && this.#path() === ROOT && (other || !!document.getElementById("thumb") !== this.#page())) this.drawOpen();
      if (this.state === "screen" && (changed || other && !this.control || !!document.getElementById("shot") !== this.#page())) this.drawScreen();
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
    this.#cancelPointer?.();
    this.#cancelPointer = undefined;
    const ctl = this.control, on = this.#act.connected(), down = on ? this.#down() : "";
    const available = on && this.#page(), current = this.#control.state;
    const active = document.activeElement?.id, keys = this.#giveKeys || active === "shot";
    this.#giveKeys = false;
    const view = available
      ? `<img id="shot" class="shot${ctl ? " yours" : ""}" alt="${esc(SCREEN.title())}" tabindex="0" draggable="false" src="${esc(this.#picture)}">`
      : `<div class="idle"><div class="rdy"><span class="mark">${ICON.mark}</span></div></div>`;
    const status = !on ? t("Control paused · Reconnecting") : !available ? down || this.#standing()
      : current === "requesting" ? t("Taking control…") : current === "refused" ? t("Couldn’t take control")
      : ctl ? t("You’re in control") : this.#inUse() ? SCREEN.using(S.name) : t("Viewing desktop");
    const button = (go: string, label: string, solid = false, selected = "") =>
      `<button type="button" class="cbtn${solid ? " solid" : ""}" data-go="${go}"${selected ? ` aria-pressed="${selected}"` : ""}>${esc(label)}</button>`;
    const actions = ctl ? button("keyboard", t("Keyboard")) + button("paste", t("Paste")) + button("handback", t("Give back control"), true)
      : !available ? "" : current === "requesting" ? button("handback", t("Cancel"))
      : button("takeover", current === "refused" ? t("Try again") : t("Take control"), true) + (this.#inUse() ? button("stoplead", t("Stop task")) : "");
    const mode = available ? button("fit", t("Fit"), false, String(!this.#actual)) + button("actual", t("Actual size"), false, String(this.#actual)) +
      button("big", this.#big ? t("Exit full screen") : t("Full screen"), false, String(this.#big)) : "";
    const old = this.faces.screen.querySelector("#screen"), scroll = [old?.scrollLeft ?? 0, old?.scrollTop ?? 0];
    this.box.classList.toggle("desktop-full", this.#big);
    html(this.faces.screen, `<div class="scrollpart"><div class="inner"><div class="screen${ctl ? " held" : ""}${this.#actual ? " native" : ""}" id="screen">${view}</div>
      <div class="desktop-actions">
        <div class="desktop-mode">${mode}</div>
        <div class="desktop-status" role="status" title="${esc(this.#downWhy())}">${esc(status)}</div>
        <div class="desktop-commands">${actions}</div>
        <p class="desktop-notice" role="alert"></p>
        ${ctl ? `<textarea id="desktop-type" aria-label="${t("Desktop keyboard")}" autocomplete="off" autocapitalize="off" spellcheck="false" rows="1"></textarea>
          <p class="desktop-keys" hidden>${t("Keyboard active. Press Esc to stop typing.")}</p>` : ""}
        <button class="back" type="button" data-go="open">${ICON.back}<span>${esc(this.#folderName())}</span></button>
      </div></div></div>`);
    const img = this.faces.screen.querySelector<HTMLImageElement>("#shot");
    if (img && ctl && this.shot) {
      const epoch = this.#control.epoch, field = $<HTMLTextAreaElement>("desktop-type");
      this.#cancelPointer = bindDesktop(img, field, this.shot, this.#actual,
        (i) => { if (this.#control.active(epoch) && img.isConnected) this.#sendDesktop(i); },
        (text) => { if (this.#control.active(epoch) && img.isConnected) this.#insert(text); },
        (enabled) => {
          if (!img.isConnected) return;
          $("screen").classList.toggle("keys", enabled);
          this.faces.screen.querySelector<HTMLElement>(".desktop-keys")!.hidden = !enabled;
          this.layout();
        },
        () => this.faces.screen.querySelector<HTMLElement>('[data-go="handback"]')?.focus());
      if (active === "desktop-type") field.focus({ preventScroll: true });
      else if (keys) img.focus({ preventScroll: true });
    }
    if (this.state === "screen") this.layout();
    if (old && this.#actual) $("screen").scrollTo(scroll[0], scroll[1]);
  }

  #fitShot(w: number): void {
    const s = document.getElementById("screen");
    if (!s) return;
    const ratio = (this.shot?.h ?? 800) / (this.shot?.w ?? 1280);
    const actions = this.faces.screen.querySelector<HTMLElement>(".desktop-actions")!;
    const h = Math.max(96, $("app").clientHeight - actions.offsetHeight - 64 - (this.#big ? 0 : innerWidth <= 720 ? 16 : 40));
    const width = w - (this.#big ? 2 : 26);
    const native = this.#actual && !!this.shot;
    s.style.width = Math.round(native ? width : Math.min(width, h / ratio)) + "px";
    s.style.height = Math.round(native ? h : Math.min(width * ratio, h)) + "px";
    const img = s.querySelector("img");
    if (native && img && this.shot) {
      img.style.width = this.shot.w + "px";
      img.style.height = this.shot.h + "px";
    }
  }

  /** Direct drops follow the same destination as the upload button, including the workspace root. */
  currentFolder(): string | undefined {
    const path = this.#path();
    if (this.state !== "open" || !this.#pane.hidden || !this.settings.hidden || !this.#act.connected()) return;
    if (this.#location.workspaceId !== this.#act.boxId() || this.#looking.has(path)) return;
    if (Array.isArray(this.#listing.get(path))) return path;
  }

  async openPath(rawPath: string): Promise<void> {
    const next = locationOf(this.#act.boxId(), rawPath);
    if (!next) {
      this.open();
      return this.#dlStatus(t("Choose a visible file in Projects or Shared."), { error: true });
    }
    if (!this.settings.hidden) this.#prefs(false);
    if (!next.segments.length || rawPath.endsWith("/")) return this.#enter(next);
    const listed = this.#pages.get(filePath(parentFolder(next)))?.entries.find((e) => e.name === next.segments.at(-1));
    if (listed?.dir) return this.#enter(next);
    await this.openFile(filePath(next));
  }

  /** A picker belongs to the folder that opened it. Revalidate after each async boundary. */
  #pickFiles(dir: string): void {
    if (dir !== this.currentFolder()) return;
    const folder = this.#location;
    const picker = document.createElement("input");
    picker.type = "file";
    picker.multiple = true;
    picker.addEventListener("change", () => {
      if (this.#location === folder && dir === this.currentFolder()) void this.uploadFilesTo(dir, picker.files ?? []);
    }, { once: true });
    picker.click();
  }

  async uploadFilesTo(dir: string, files: Iterable<File>): Promise<void> {
    const list = [...files];
    if (!list.length || dir !== this.currentFolder()) return;
    if (this.#transfers.has("upload")) return this.#dlStatus(t("Wait for the current upload to finish."), { error: true });
    const op = this.#transfers.start("upload", this.#act.boxId(), this.#act.boxId);
    this.#retryUpload = undefined;
    const saved: string[] = [], failures: string[] = [], retry: File[] = [];
    try {
      for (const f of list) {
        const name = uploadName(f.name);
        try {
          const issue = sensitive(f.name) || (f.size > UPLOAD_MAX_BYTES ? t("Files must be 100 MB or smaller.") : await scanFile(f));
          if (!op.active()) return;
          if (issue) {
            failures.push(issue);
            continue;
          }
          const path = await uploadFile(dir, f, {
            files: this.#act.files,
            active: op.active,
            progress: (path, sent, total) => this.#dlStatus(t("Uploading {path}… {sent} / {total}", {
              path, sent: formatSize(sent), total: formatSize(total),
            })),
          });
          if (!op.active()) return;
          saved.push(path);
        } catch (e) {
          if (!op.active()) return;
          failures.push(t("Couldn’t upload {name}. {reason}", { name, reason: this.#act.explain(e, false) }));
          retry.push(f);
        }
      }
      const summary = t("Uploaded {saved} of {total}.", { saved: saved.length, total: list.length });
      const paths = saved.join(", ");
      if (retry.length) this.#retryUpload = { dir, files: retry };
      this.#dlStatus([summary, paths, failures[0]].filter(Boolean).join(" "), { error: !!failures.length, autoClear: !failures.length });
      if (saved.length) await this.#list(dir);
      else if (this.state === "open") this.drawOpen();
    } finally {
      op.finish();
    }
  }

  // ---- a file, wide and in glass, with what changed since you last looked marked ----
  // The folder breadcrumb always opens the parent. Close returns to the list (including Recent)
  // or conversation that opened the file, even after the preview has been folded away for a question.
  #closeFile(): void {
    this.#saved = undefined;
    const path = this.file, from = this.#fileFrom;
    if (from) {
      this.#location = from;
      this.open();
    } else this.rest();
    if (!path) return;
    const origin = from ? this.faces.open : $("column");
    const button = [...origin.querySelectorAll<HTMLElement>(`[data-file="${CSS.escape(path)}"]`)].find((b) => b.offsetHeight);
    button?.focus({ preventScroll: true });
  }

  async openFile(path: string, compare = false): Promise<void> {
    const location = locationOf(this.#act.boxId(), path);
    if (!location?.segments.length || path.endsWith("/")) return this.openPath(path);
    if (this.state !== "file") this.#fileFrom = this.state === "open" ? this.#location : undefined;
    this.#saved = undefined;
    this.file = path;
    this.#location = parentFolder(location);
    const prior = compare && this.state === "file" && this.#text?.path === path ? this.#text : undefined;
    this.#text = undefined;
    this.#blob = undefined;
    this.#previews.invalidate(path);
    const mine = ++this.#opens, version = ++this.#previewCheck;
    const current = () => mine === this.#opens && this.file === path && location.workspaceId === this.#act.boxId();
    const name = location.segments.at(-1)!;
    const listed = this.#pages.get(this.#path())?.entries.find((e) => e.name === name);
    const knownSize = listed?.size;
    const folder = [...(location.root === "shared" ? [t("Shared")] : []), ...this.#location.segments].join(" / ") || t("Your projects");
    const paths = artifactPaths(path, this.#pages.get(this.#path())?.entries, this.#act.recent());
    const baseTools = `<button type="button" class="vt discuss" data-go="discuss" title="${esc(t("Ask about this file"))}" aria-label="${esc(t("Ask about this file"))}">${ICON.ask}<span>${t("Ask")}</span></button><button class="vt" type="button" data-go="copy-path" aria-label="${esc(t("Copy the path"))}" title="${esc(t("Copy the path"))}">${ICON.copy}</button><button class="vt" type="button" data-dl="${esc(path)}" aria-label="${esc(t("Download"))}" title="${esc(t("Download"))}">${ICON.down}</button>`;
    const frame = (body: string, pill = "", foot = "", tools = "") => {
      const focus = this.faces.file.querySelector<HTMLElement>("[data-slide]:focus")?.dataset.slide;
      html(this.faces.file, `<div class="vh"><div class="vtitle">
          <button class="back" type="button" data-go="open" title="${esc(folder)}">${ICON.back}<span>${esc(folder)}</span></button>
          <div class="nm" role="status" title="${esc(path)}">${esc(name)}</div>
        </div>${pill}${tools}<button class="x" type="button" data-go="close-file" aria-label="${esc(t("Close the file"))}" title="${esc(t("Close file (Esc)"))}">${ICON.x}</button></div>
        <p class="dl-msg" id="v-dl-msg" role="status" hidden></p>
        <div class="vbody">${body}</div><div class="vfoot">${foot}</div>
        <div class="vfoot updated" role="status" hidden><span>${t("New version available")}</span><span class="sp"></span><button class="btn" type="button" data-go="reload-file">${t("View changes")}</button></div>`);
      artifactCarousel(this.faces.file, paths, path, (next) => void this.openPath(next));
      if (focus) this.faces.file.querySelector<HTMLElement>(`[data-slide="${focus}"]`)?.focus({ preventScroll: true });
      this.#imageFallback();
    };
    const binaryCard = (why: string, size?: number) => {
      const sz = size !== undefined && size > 0 ? ` (${formatSize(size)})` : "";
      frame(
        `<div class="vbin"><p class="vbin-t">${esc(name)}${esc(sz)}</p><p class="vbin-s">${esc(why)}</p><button class="cbtn solid vbin-dl" type="button" data-dl="${esc(path)}">${ICON.down}<span>${t("Download")}</span></button></div>`,
        "",
        size !== undefined && size > 0 ? `<span>${esc(formatSize(size))}</span>` : `<span>${t("Ready to download")}</span>`,
        baseTools,
      );
    };
    frame(`<p class="artifact-state" role="status">${t("Opening…")}</p>`);
    this.setState("file");
    if (!compare && !this.faces.file.contains(document.activeElement)) {
      this.faces.file.tabIndex = -1;
      this.faces.file.focus({ preventScroll: true });
    }
    // A path from chat can name a folder without a trailing slash. Ask for a typed
    // listing instead of matching a translated error. Nothing can be dropped while resolving.
    if (!listed) {
      const folder = await this.#act.files("list", path, undefined, undefined, undefined, 0, PAGE_SIZE)
        .then((result) => directoryPage(result), () => undefined);
      if (!current()) return;
      if (folder) return this.#enter(location);
    }
    const ext = (name.match(/\.([^.]+)$/)?.[1] ?? "").toLowerCase();
    // Raster images: stream binary chunks up to PREVIEW_MAX and render inline, with instant Download.
    if (RASTER.has(ext)) {
      const mime = IMAGE_MIME[ext];
      if (!mime || (knownSize !== undefined && knownSize > PREVIEW_MAX)) {
        await this.#pressOver();
        if (current()) binaryCard(knownSize && knownSize > PREVIEW_MAX ? t("Image is too large to preview here.") : t("Download this image to view it on this device."), knownSize);
        return;
      }
      try {
        const fetched = await this.#fetchBytes(path, { maxBytes: PREVIEW_MAX, active: current });
        await this.#pressOver();
        if (!current()) return;
        if (fetched === "too-large") return binaryCard(t("Image is too large to preview here."), knownSize);
        this.#blob = { path, chunks: fetched.chunks, name: fetched.name };
        const src = `data:${mime};base64,${encodeBase64(fetched.chunks)}`;
        frame(`<div class="vimg"><img alt="${esc(name)}" src="${src}"></div>`, "", `<span>${esc(formatSize(fetched.size))}</span>`, baseTools);
        return;
      } catch (e) {
        await this.#pressOver();
        if (current()) frame(`<p class="quiet pad">${t("Couldn’t open it.")} ${esc(this.#act.explain(e, false))}</p>`);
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
      const reason = (e as Error)?.message ?? "";
      if (/too large|not text|utf-8/i.test(reason)) {
        const isLarge = /too large/i.test(reason);
        return binaryCard(isLarge ? t("Too large to preview here.") : t("Download this file to open it on this device."), knownSize);
      }
      frame(`<p class="quiet pad">${t("Couldn’t open it.")} ${esc(msg)}</p>`);
      return;
    }
    // What this browser keeps of a file it showed is a mark for each line, not the text: enough to say what changed.
    if (!current()) return;
    const key = `lines:${location.workspaceId}:${path}`, lines = text.split("\n").length;
    const now = lines <= 20_000 ? await lineMarks(text) : undefined;
    // Compare exactly what was on screen, even if another tab has newer marks.
    const previous = now && prior?.marks ? prior : undefined;
    const seen = previous?.marks ?? (now && await store.get<string[]>(key).catch(() => undefined));
    // (drawn once no press is under way: its way back and its Close are where the press may be)
    await this.#pressOver();
    if (!current()) return;
    const deleted = new Map<number, number>();
    const { added: marks, removed } = seen && now ? lineChanges(seen, now, deleted) : { added: new Set<number>(), removed: new Map<number, number>() };
    const out = [...(previous ? deleted : removed).values()].reduce((t, n) => t + n, 0);
    const said = [marks.size && t("Lines changed: {count}", { count: marks.size }), out && t("Removed: {count}", { count: out })].filter(Boolean).join(" · ");
    const foot = !now ? `<span>${t("Change tracking is available for files up to 20,000 lines.")}</span>`
      : !seen ? `<span>${t("First time you’ve opened it here")}</span>`
      : said ? `<span>${said}</span><span class="sp"></span><button class="btn" type="button" data-go="undo">${esc(t("Ask {name} to undo", { name: S.name }))}</button>`
      : `<span>${t("No changes since you last looked")}</span>`;
    // (its tools: the next and the previous change, where there are changes; its path, copied; the file, downloaded)
    const tools = `${said ? `<span class="vnav"><button class="vt" type="button" data-go="prev-change" aria-label="${esc(t("Previous change"))}" title="${esc(t("Previous change"))}">${ICON.prev}</button><button class="vt" type="button" data-go="next-change" aria-label="${esc(t("Next change"))}" title="${esc(t("Next change"))}">${ICON.next}</button></span>` : ""}${baseTools}`;
    const body = ext === "svg" && text.length < 2_000_000 ? `<div class="vimg"><img alt="${esc(name)}" src="data:image/svg+xml;base64,${b64(text)}"></div>`
      : !text ? `<p class="artifact-state">${t("This file is empty.")}</p>` : fileHTML(path, text, marks, removed, true);
    this.#text = { path, text, marks: now };
    frame(body, marks.size || out ? `<span class="pill">${[marks.size && `+${marks.size}`, out && `−${out}`].filter(Boolean).join(" ")}</span>` : "", foot, tools);
    this.#previewModes(body, text, marks, deleted, previous?.text);
    if (version === this.#previewCheck && this.#act.connected()) this.#previews.remember(path, text);
    requestAnimationFrame(() => {
      if (!current()) return;
      const first = this.faces.file.querySelector<HTMLElement>(".cl.add, .cl.del, .chg"), body = this.faces.file.querySelector<HTMLElement>(".vbody");
      if (first && body) {
        const top = within(first, body);
        // Keep the diff layout controls in view when the first change already fits.
        if (top + first.offsetHeight > body.clientHeight) body.scrollTop = Math.max(0, top - 80);
      }
    });
    if (now) await store.update<string[]>(key, () => now).catch(() => {});
  }

  #imageFallback(): void {
    const img = this.faces.file.querySelector<HTMLImageElement>(".vimg img");
    if (!img) return;
    const unavailable = () => {
      if (!img.parentElement) return;
      img.parentElement.classList.add("none");
      img.parentElement.textContent = t("This image couldn’t be displayed. You can still download it.");
    };
    img.onerror = unavailable;
    if (img.complete && !img.naturalWidth) unavailable();
  }

  /** Source is inert text, including for SVG. The change list is paged independently
   * of the formatted preview, so a deletion or change after line 5,000 is reachable. */
  #previewModes(preview: string, text: string, marks: Set<number>, removed: Map<number, number>, before?: string): void {
    const face = this.faces.file, body = face.querySelector<HTMLElement>(".vbody")!;
    const lines = text.split("\n"), changed = diffRows(lines, marks, removed, before?.split("\n"));
    const overflow = lines.length > 5000 && changed.some((row) => row.at > 5000) && !!body.querySelector(".code");
    const tabs = el(`<div class="preview-modes" role="group" aria-label="${t("File view")}">
      <button type="button" data-mode="preview" aria-pressed="true">${t("Formatted")}</button>
      <button type="button" data-mode="source" aria-pressed="false">${t("Source")}</button>
      <button type="button" data-mode="changes" aria-pressed="false"${changed.length ? "" : " disabled"}>${t("Changes")}</button></div>`);
    body.before(tabs);
    const copy = body.querySelector(".code") ? installCodeCopy(tabs, text) : undefined;
    const enhance = () => {
      interactiveCSV(body, text);
      codeButtons(body.querySelectorAll<HTMLPreElement>(".doc pre"));
    };
    enhance();
    const notice = el(`<div class="preview-limit">${t("Showing the first 5,000 lines. Changes also exist outside this preview.")}
      <button class="s-link" type="button">${t("Show changed section")}</button></div>`);
    if (overflow) body.before(notice);
    const changes = diffView(body, lines, changed);
    const select = (mode: string) => {
      if (copy) copy.hidden = mode === "changes";
      for (const btn of tabs.querySelectorAll<HTMLButtonElement>("button[data-mode]")) btn.setAttribute("aria-pressed", String(btn.dataset.mode === mode));
      notice.hidden = mode !== "preview";
      const nav = face.querySelector<HTMLElement>(".vnav");
      if (nav) nav.hidden = mode === "source";
      if (mode === "preview") {
        html(body, preview);
        enhance();
        this.#imageFallback();
      } else if (mode === "source") {
        const source = document.createElement("pre");
        source.className = "file-source";
        source.textContent = text;
        body.replaceChildren(source);
      } else changes.show();
      body.scrollTo(0, 0);
    };
    notice.querySelector("button")!.onclick = () => {
      changes.seek(changed.findIndex((row) => row.at > 5000));
      select("changes");
      tabs.querySelector<HTMLButtonElement>('[data-mode="changes"]')?.focus();
    };
    for (const btn of tabs.querySelectorAll<HTMLButtonElement>("button[data-mode]")) btn.onclick = () => select(btn.dataset.mode!);
    if (before !== undefined && changed.length) select("changes");
  }

  /** Streams a file (or prepared /zip/<id>) from the workspace in 1 MiB chunks over the encrypted channel. */
  async #fetchBytes(
    path: string,
    opts: { maxBytes?: number; rev?: string; active: () => boolean; onProgress?: (loaded: number, total: number) => void },
  ): Promise<{ chunks: Uint8Array[]; name: string; size: number } | "too-large"> {
    const chunks: Uint8Array[] = [];
    let offset = 0, total = 0, rev = opts.rev, name = path.split("/").pop() || "file";
    for (;;) {
      const res = await this.#act.files("chunk", path, undefined, rev, undefined, offset, CHUNK_SIZE) as {
        data: string; size: number; offset: number; rev: string; done: boolean; name: string;
      };
      if (!opts.active()) throw new DOMException("Cancelled", "AbortError");
      if (!Number.isSafeInteger(res.size) || res.size < 0 || res.offset !== offset || !res.rev || (rev && rev !== res.rev) || (offset && total !== res.size)) {
        throw new Error(t("The file changed during download. Try again."));
      }
      if (opts.maxBytes !== undefined && res.size > opts.maxBytes) return "too-large";
      total = res.size;
      rev = res.rev;
      name = res.name || name;
      const piece = res.data ? decodeBase64(res.data) : new Uint8Array(0);
      if (piece.length) chunks.push(piece);
      offset += piece.length;
      opts.onProgress?.(offset, total);
      if (res.done || !piece.length || offset >= total) {
        if (!res.done || offset !== total) throw new Error(t("The download was incomplete. Try again."));
        break;
      }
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

  async #downloadFile(path: string, trigger?: HTMLElement, zip = false): Promise<void> {
    const key = zip ? "zip:" + path : path;
    if (!this.#act.connected() || this.#transfers.has(key)) return;
    const op = this.#transfers.start(key, this.#act.boxId(), this.#act.boxId);
    const inFile = this.state === "file" && this.file === path;
    const name = path.split("/").pop()!;
    trigger?.setAttribute("data-busy", "1");
    try {
      if (inFile && this.#text?.path === path) this.#saveBlob([this.#text.text], name);
      else if (inFile && this.#blob?.path === path) this.#saveBlob(this.#blob.chunks as BlobPart[], this.#blob.name);
      else {
        this.#dlStatus(zip ? t("Zipping {name}…", { name }) : t("Downloading {name}…", { name }), { inFile });
        const archive = zip ? await this.#act.files("zip", path) as { zip: string; name: string; rev: string; size: number } : undefined;
        if (!op.active()) return;
        if (zip && (!archive?.rev || !/^\/zip\/[0-9a-f]{32}$/.test(archive.zip))) throw new Error(t("Couldn’t prepare the archive."));
        const result = await this.#fetchBytes(archive?.zip ?? path, {
          active: op.active,
          rev: archive?.rev,
          onProgress: (loaded, total) => {
            if (total > CHUNK_SIZE) this.#dlStatus(t("Downloading {name}… {sent} / {total}", { name, sent: formatSize(loaded), total: formatSize(total) }), { inFile });
          },
        });
        if (!op.active() || result === "too-large") return;
        if (archive && archive.size !== result.size) throw new Error(t("The download was incomplete. Try again."));
        this.#saveBlob(result.chunks as BlobPart[], archive?.name ?? result.name, zip ? "application/zip" : undefined);
      }
      if (trigger) this.#flash(trigger);
      this.#dlStatus(t("Download started for {name}.", { name }), { inFile, autoClear: true });
    } catch (e) {
      if (op.active()) this.#dlStatus(t("Couldn’t download {name}. {reason}", { name, reason: this.#act.explain(e, false) }), { error: true, inFile });
    } finally {
      op.finish();
      trigger?.removeAttribute("data-busy");
    }
  }

  // ---- settings: the name, the backdrop, your devices ----
  /** A confirmation can extend below the visible part of the sheet. Keep both choices in view. */
  #revealConfirmation(): void {
    this.settings.querySelector('[data-press="sure"]')?.closest(".dev-sure")?.scrollIntoView({ block: "nearest" });
  }

  /** Settings, at one device's line with its Details open (a device's Review in the conversation leads here). */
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
    if (btn.firstElementChild) btn.firstElementChild.textContent = this.hasStudio ? t("Model Studio") : t("Switch model");
    const label = this.#act.studio?.()?.name ?? (this.#model && "own" in this.#model ? (this.#model.name ?? t("Your model")) : this.#model && "trial" in this.#model ? t("Trial model") : "");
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

  #studioError = "";
  studioChanged(): void {
    this.#studioError = "";
    this.#syncMenuModel();
    if (!this.settings.hidden) this.drawSecrets();
  }

  setStudioError(msg: string): void {
    this.#studioError = msg;
    const line = this.settings.querySelector<HTMLElement>("#gs-load-error");
    if (line) {
      line.hidden = !msg;
      line.textContent = msg;
    }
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
    if (this.state === "screen") this.open();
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
    if (composing(e)) return;
    if (e.key === "Escape") return (e.preventDefault(), e.stopPropagation(), this.#acctMenu(false, true));
    if (e.key === "Tab") return this.#acctMenu(false);
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const items = [...m.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : (at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  }

  /** The account shortcut follows the same navigation as Settings → Devices. */
  #showDevices(): void {
    setTimeout(() => {
      this.openPreferences();
      const tab = this.settings.querySelector<HTMLButtonElement>('[data-sec="devices"]')!;
      tab.click();
      tab.focus({ preventScroll: true });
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
    if (path) {
      this.#previews.invalidate(path);
      // A change while the file is still opening must not put the stale read into search.
      if (this.file && containsPath(path, this.file)) this.#previewCheck++;
    }
    if (this.state === "open") {
      const cur = this.#path();
      if (!path || containsPath(cur, path)) void this.#list(cur);
    } else if (this.state === "file" && this.#text && (!path || path === this.file)) {
      const preview = this.#text, check = ++this.#previewCheck;
      void this.#act.files("read", preview.path).then(async (res) => {
        await this.#pressOver();
        if (this.state !== "file" || preview !== this.#text || check !== this.#previewCheck) return;
        const changed = preview.text !== String((res as { text?: unknown })?.text ?? "");
        if (changed) this.#previews.invalidate(preview.path);
        else if (path) this.#previews.remember(preview.path, preview.text);
        const face = this.faces.file;
        face.querySelector<HTMLElement>(".vfoot")!.hidden = changed;
        face.querySelector<HTMLElement>(".updated")!.hidden = !changed;
        const download = face.querySelector<HTMLElement>("[data-dl]")!;
        download.title = changed ? t("Download the displayed version") : t("Download");
        download.setAttribute("aria-label", download.title);
      }).catch(() => {
        if (check === this.#previewCheck) this.#previews.invalidate(preview.path);
      });
    }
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
        if (composing(e)) return;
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
      const secs: [string, string][] = [["cora", S.name], ["devices", t("Devices")], ["secrets", t("Secrets")], ["look", t("Appearance")], ["browser", t("This browser")], ["account", t("Account")]];
      html(this.settings, `<div class="s-sheet"><header class="s-head"><h2>${t("Settings")}</h2><button class="x" type="button" data-go="settings-close" aria-label="${esc(t("Close Settings"))}">${ICON.x}</button></header>
        <div class="s-main"><nav class="s-nav" aria-label="${esc(t("Sections"))}">${secs.map(([k, n]) => `<button type="button" data-sec="${k}"${k === "cora" ? ' data-agent-name' : ""}>${esc(n)}</button>`).join("")}</nav>
        <div class="s-scroll" id="s-scroll"><div class="s-body">
        <section class="s-sec s-profile" data-s="cora"><h3 class="s-h" data-agent-name>${esc(S.name)}</h3><div class="s-group">
          <div class="s-line"><label class="s-k" for="agent-name">${t("Name")}</label><input class="s-in s-inline" id="agent-name" maxlength="24" autocomplete="off" spellcheck="false" value="${esc(S.name)}"></div>
          <div class="s-line s-top"><span class="s-k">${t("Model")}</span><div id="s-model"></div></div></div></section>
        ${devicesSection(this.#act.workspaceAddress(), S.name)}
        <section class="s-sec" data-s="secrets"><h3 class="s-h s-title">${t("Secrets")}</h3><div class="s-group" id="s-secrets"></div></section>
        <section class="s-sec s-themes" data-s="look"><h3 class="s-h s-title">${t("Appearance")}</h3>
          <div class="swatches" role="group" aria-label="${esc(t("Theme"))}">
            <button type="button" data-theme="sky"><span class="sample" aria-hidden="true"><i></i><i></i></span>${t("Shore")}</button>
            <button type="button" data-theme="places"><span class="sample" aria-hidden="true"><i></i><i></i></span>${t("Places")}</button>
            <button type="button" data-theme="horizon"><span class="sample" aria-hidden="true"><i></i><i></i></span>${t("Horizon")}</button>
          </div>
          <div class="modes" role="group" aria-label="${esc(t("Color mode"))}">
            <button type="button" data-mode="system" title="${esc(t("Follow your device’s appearance"))}">${ICON.host}${t("System")}</button>
            <button type="button" data-mode="light"><svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="4"/><path d="M10 1v2m0 14v2M1 10h2m14 0h2M3.6 3.6 5 5m10 10 1.4 1.4m0-12.8L15 5M5 15l-1.4 1.4"/></svg>${t("Light")}</button>
            <button type="button" data-mode="dark"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M17.6 12A7.8 7.8 0 0 1 8 2.4 7.8 7.8 0 1 0 17.6 12Z"/></svg>${t("Dark")}</button>
          </div>
          <div class="place-picker" role="group" aria-label="${esc(t("Wallpaper"))}">
            <button type="button" data-go="place-prev" aria-label="${esc(t("Previous wallpaper"))}">${ICON.back}</button>
            <span class="place-title" aria-live="polite" aria-atomic="true"><span id="place-name"></span><small id="place-region"></small></span>
            <button type="button" data-go="place-next" aria-label="${esc(t("Next wallpaper"))}">${ICON.back}</button>
            <button type="button" id="place-daily" data-go="place-daily" role="switch" aria-label="${esc(t("Change wallpaper daily"))}">${t("Daily")}<span aria-hidden="true"></span></button>
          </div>
          <a class="s-link place-credits" href="places/credits.html" target="_blank" rel="noopener noreferrer">${t("Scene credits")}</a>
        </section>
        <section class="s-sec" data-s="browser"><h3 class="s-h s-title">${t("This browser")}</h3><div class="s-group">
          <div class="s-line"><label class="s-k" for="app-language">${t("Language")}</label>
            <select class="s-in s-inline" id="app-language" aria-describedby="language-hint">
              <option value="en" lang="en">English</option><option value="ru" lang="ru">Русский</option><option value="zh" lang="zh-Hans">简体中文</option>
            </select>
          </div>
          <p class="s-note" id="language-hint" role="status">${t("Applies the next time you open Io in this browser.")}</p>
        </div><div class="s-group"><p class="s-note">${
        EXTENSION
          ? `${t("With your permission, {name} can use your open tabs and signed-in accounts.", { name: `<span data-agent-name>${esc(S.name)}</span>` })}`
          : `${t("With the Io extension, you can let {name} use your open tabs and signed-in accounts in this browser.", { name: `<span data-agent-name>${esc(S.name)}</span>` })} <a class="s-link" href="${guidePath}/extension/" target="_blank" rel="noopener">${t("Add the extension")}</a>`
      }</p></div></section>
        <section class="s-sec" data-s="account"><h3 class="s-h s-title">${t("Account")}</h3><div class="s-group"><div class="s-line"><span class="s-k">${t("Workspace")}</span><span id="s-where"></span></div><div class="s-out" id="s-out"></div></div></section>
        </div></div></div></div>`);
      syncAppearance();
      const language = $<HTMLSelectElement>("app-language");
      language.value = lang;
      try {
        const saved = localStorage.getItem("io-app.language");
        if (saved && ["en", "ru", "zh"].includes(saved)) language.value = saved;
      } catch { /* Keep the current language if storage isn't available. */ }
      language.addEventListener("change", () => {
        const hint = $("language-hint");
        try {
          localStorage.setItem("io-app.language", language.value);
          hint.textContent = t("Language saved. It will apply the next time you open Io in this browser.");
        } catch {
          language.value = lang;
          hint.textContent = t("This browser couldn’t save your language.");
        }
      });
      this.#sections();
      // Firefox applies user-select: all on drag, but a click should also select the complete address.
      const address = this.settings.querySelector("#s-address");
      address?.addEventListener("click", () => getSelection()?.selectAllChildren(address));
      const name = $<HTMLInputElement>("agent-name");
      // A touch keyboard would cover half the sheet before a section had been chosen.
      const start = matchMedia("(max-width: 690px), (pointer: coarse)").matches
        ? this.settings.querySelector<HTMLElement>('[data-go="settings-close"]') : name;
      start?.focus({ preventScroll: true });
      name.addEventListener("blur", () => name.value = S.name);
      name.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !composing(e)) name.blur();
      });
    }
    $("s-where").textContent = this.#act.how() || t("This device");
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

  /** Refresh just the device rows, leaving the workspace address and the rest of Settings undisturbed. */
  drawDevices(): void {
    const host = this.settings.querySelector<HTMLElement>("#s-device-rows");
    if (!host || this.settings.hidden || this.#underPress("devices", () => this.drawDevices())) return;
    const a = this.#act, live = a.connected(), off = live ? "" : " disabled", drawn = a.list(), at = $("s-scroll").scrollTop;
    const devices = a.devices(), me = devices.find((d) => d.me);
    const capability = (devices: Device[]) => JSON.stringify(devices.map(({ id, canUnlock }) => [id, canUnlock]));
    const snapshot = capability(devices);
    const again = () => this.drawDevices(), still = () => a.connected() && a.list() === drawn && snapshot === capability(a.devices());
    const note = (key: string) => this.#notes.has(key) ? `<small class="said">${esc(this.#notes.get(key))}</small>` : "";
    const act = document.activeElement as HTMLInputElement | null, at2 = act?.closest<HTMLElement>("[data-k]");
    const held = at2 && this.settings.contains(at2) ? { k: at2.dataset.k!, press: act!.dataset.press, detail: act!.dataset.det, caret: act!.tagName === "INPUT" ? act!.selectionStart : null } : undefined;
    // the question before something that cannot be taken back: a control of its own, at rest before it counts
    const sure = (key: string, ask: string, yes: string, no: string, live: boolean, signed: (p: Press) => Promise<unknown>) => {
      const risk = () => {
        const id = key === "forget" ? me?.id : key;
        if (!id) return "unknown";
        const gone = key === "forget" ? new Set([id]) : a.leaving?.(id);
        return gone ? unlockRisk(a.devices(), gone) : "unknown";
      };
      const prior = risk();
      const warning = prior === "safe" ? "" : `<div class="unlock-risk" role="alert"><strong>${
        prior === "last" ? t("This removes the last browser that can unlock the vault.") : t("Another browser might not be able to unlock the vault.")
      }</strong><p>${t("The recovery key restores your address only. Before continuing, check that another browser can unlock your encrypted history and secrets.")}</p>
        <label><input type="checkbox"> ${t("I understand that I could lose access to my encrypted data.")}</label></div>`;
      const row = el(`<div class="dev-sure"><span>${ask}</span>${warning}<div class="ask-b"><button class="cbtn danger solid" type="button" data-press="sure"${live ? off : ""}>${yes}</button><button class="cbtn ghost" type="button">${no}</button></div></div>`);
      const button = row.querySelector<HTMLButtonElement>('[data-press="sure"]')!;
      const confirm = row.querySelector<HTMLInputElement>('input[type="checkbox"]');
      let understood = !confirm;
      if (confirm) {
        button.disabled = true;
        confirm.addEventListener("change", (e) => {
          understood = e.isTrusted && confirm.checked;
          button.disabled = !understood || (live && !still());
        });
      }
      const intent = this.#sure;
      onPress(button, `sure:${key}:${drawn}:${prior}`, {
        still: () => understood && this.#sure === intent && prior === risk() &&
          (live ? still() : a.gone() && a.list() === drawn && snapshot === capability(a.devices())),
        stale: again,
        act: (p) => (this.#sure = undefined, void this.#do(key, live, () => signed(p), again)),
      });
      row.querySelector(".ghost")!.addEventListener("click", () => (this.#sure = undefined, again()));
      return row;
    };
    /** What removing a device takes with it, in a few words (the question says it before the press). */
    const leaving = (d: Device) => {
      const r = a.removal(d.id);
      if (!r) return undefined;
      const also = [
        r.gone.length ? t("This also removes {names}.", { names: esc(all(r.gone)) }) : "",
        r.alone.length ? t("{names} will keep access.", { names: esc(all(r.alone)) }) : "",
        r.self ? t("This browser will keep its access.") : "",
        r.guests.length || r.visits.length ? t("Invitations and visits for {names} will end.", { names: esc(all([...r.guests, ...r.visits])) }) : "",
        r.left === 0 ? t("This will disconnect every device. To reconnect, run ~/.io/bin/io pair on the computer running Io and choose Recover a workspace in the browser.") : "",
      ].filter(Boolean).join(" ");
      return sure(d.id, `${d.me ? t("Sign out of this browser?") : t("Remove {name}?", { name: esc(d.name) })} ${also}`, d.me ? t("Sign out") : t("Remove"), d.me ? t("Stay") : t("Keep it"), true, (p) => a.remove(p, d.id));
    };
    const rows: HTMLElement[] = [], add = (k: string, row: HTMLElement) => (row.dataset.k = k, rows.push(row), row);
    if (!live) rows.push(el(`<p class="s-off">${t("You can remove devices when Io reconnects.")}</p>`));
    for (const d of devices) {
      const open = this.#det.has(`dev:${d.id}`);
      const kind = /iphone|ipad|android|mobile/i.test(d.name) ? ICON.device : ICON.host;
      const row = el(`<div class="dev-row"><div class="dev">${kind}<button class="dn" type="button" data-det="dev:${esc(d.id)}" aria-expanded="${open}" title="${esc(t("Device details"))}"><span>${esc(d.name)}</span> <em>${d.me ? t("This browser") : esc(d.from)}</em>${
        d.canUnlock === undefined ? "" : `<small class="unlock-badge">${d.canUnlock ? t("Can unlock the vault") : t("Approved · Needs vault access")}</small>`
      }</button>
        <button class="s-link" type="button" data-press="remove"${off}${this.#busy.has(d.id) ? " disabled" : ""} aria-label="${d.me ? t("Sign out of this browser") : t("Remove {name}", { name: esc(d.name) })}">${d.me ? t("Sign out") : t("Remove")}</button>
        <small class="s-d" data-detof="dev:${esc(d.id)}"${open ? "" : " hidden"}>${t("Code")} <span class="fp">${esc(d.fp)}</span>${d.me ? `<br>${esc(d.from)}` : ""}${
        d.me && a.promised() === false ? "<br>" + t("Clearing site data may delete this browser’s Io key. You can reconnect from the computer running Io.") : ""
      }</small></div>${note(d.id)}</div>`);
      onPress(row.querySelector<HTMLElement>('[data-press="remove"]')!, `remove:${d.id}:${drawn}`, { still, stale: again, act: () => (this.#notes.delete(d.id), this.#confirmRemoval(d.id, again)) });
      const q = this.#sure === d.id ? leaving(d) : undefined;
      if (q) row.append(q);
      add(d.id, row);
    }
    const check = a.numbers();
    if (check) {
      // (after a setup by a note: the installer's six numbers, typed here, or that they were)
      const row = el(`<div class="dev-row">${check === "checked" ? `<small class="s-d">${t("Computer verified during setup.")}</small>` : this.#numbers ? "" : `<button class="s-link" type="button">${t("Check the six numbers from setup")}</button>`}</div>`);
      row.querySelector("button")?.addEventListener("click", () => {
        drawNumbers(this.#numbers = el(`<div class="lend"></div>`), { check: (t) => a.checkNumbers(t), leave: (p) => a.forget(p) });
        again();
        this.#numbers.querySelector("input")?.focus();
      });
      if (check !== "checked" && this.#numbers) row.append(this.#numbers);
      add("numbers", row);
    }
    for (const name of a.unconfirmed()) rows.push(el(`<div class="dev-wait"><span class="pulse"></span><span>${esc(t("Removal pending for {name}. The computer running Io hasn’t confirmed it yet.", { name }))}</span></div>`));
    if (a.gone()) {
      const row = el(`<div class="dev-row"><button class="s-link" type="button" data-press="forget">${t("Forget this connection on this browser")}</button>${note("forget")}</div>`);
      onPress(row.querySelector<HTMLElement>("button")!, "forget", { act: () => this.#confirmRemoval("forget", again) });
      if (this.#sure === "forget") {
        row.append(sure("forget", t("Delete this browser’s connection key? It will stay in the device list until you remove it from another device."), t("Forget it"), t("Keep it"), false, (p) => a.forget(p)));
      }
      add("forget", row);
    }
    host.replaceChildren(...rows);
    // At the foot of the sheet, quiet: signing out of this browser, asked there as on its line.
    const out = this.settings.querySelector<HTMLElement>("#s-out");
    if (out) {
      const parts: HTMLElement[] = [];
      if (me) {
        const row = el(`<div class="dev-row" data-k="out"><button class="s-link s-quiet" type="button" data-press="signout"${off}${this.#busy.has(me.id) ? " disabled" : ""}>${t("Sign out of this browser")}</button></div>`);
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
      const destinations = providers.length ? new Intl.ListFormat(locale).format(providers) : models ? t("{name}’s model", { name: S.name }) : "";
      // one line: its name and where it goes, and Remove; how it is sent, where it was typed and when, behind its name
      const row = el(`<div class="dev-row"><div class="dev">${ICON.key}<button class="dn" type="button" data-det="${esc(key)}" aria-expanded="${open}" title="${esc(t("Secret details"))}"><span>${esc(s.name)}</span>${
        s.host ? ` <em>${esc(s.host)}</em>` : ""
      }</button><button class="s-link" type="button" data-press="remove"${off}${this.#busy.has(key) ? " disabled" : ""}>${t("Remove")}</button><small class="s-d" data-detof="${esc(key)}"${open ? "" : " hidden"}>${
        scope(s)
      }<br>${esc(t("Entered {date} on {device}.", { date: new Date(s.at).toLocaleDateString(locale, { day: "numeric", month: "short" }), device: s.device === S.me ? t("this device") : from ?? t("another device") }))}${
        destinations ? "<br>" + t("This is the API key for {names}.", { names: esc(destinations) }) : ""
      }</small></div>${note(key)}</div>`);
      onPress(row.querySelector<HTMLElement>('[data-press="remove"]')!, `remove:${key}`, { still: () => a.connected(), stale: again, act: () => (this.#notes.delete(key), this.#confirmRemoval(key, again)) });
      if (this.#sure === key) {
        const sure = el(`<div class="dev-sure"><span>${esc(t("Remove {name}?", { name: s.name }))}${
          destinations ? " " + t("This also removes the API key for {names}.", { names: esc(destinations) }) : ""
        } ${t("Anything that uses this secret will stop working until you enter it again.")}</span><div class="ask-b"><button class="cbtn danger solid" type="button" data-press="sure"${off}>${t("Remove")}</button><button class="cbtn ghost" type="button">${t("Keep it")}</button></div></div>`);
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
          ? t("Your secrets will appear here when another device unlocks them.")
          : this.#secrets
          ? t("No secrets saved. If {name} needs a password or API key, you’ll see a separate field in chat.", { name: esc(S.name) })
          : a.connected()
          ? t("Loading secrets…")
          : t("Connect to Io to see your secrets.")
      }</p>`));
    }
    if (this.#notes.has("secrets")) rows.push(el(`<p class="s-note">${note("secrets")}</p>`));
    // The Door reports when the vault locked. Details say how to open it.
    const v = this.#vault;
    if (v && "locked" in v) {
      rows.unshift(el(`<p class="s-note s-warn">${esc(t("Locked since the computer running Io started at {time}.", { time: hhmm(v.locked) }))} <button class="s-link" type="button" data-det="vault" aria-expanded="${this.#det.has("vault")}">${t("Details")}</button></p>`));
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
        <button type="button" class="s-link" id="open-studio" aria-haspopup="dialog" aria-controls="studio"${off}>${t("Model Studio")}${ICON.next}</button><small id="gs-load-error" role="alert"${this.#studioError ? "" : " hidden"}>${esc(this.#studioError)}</small></div>`);
      modelHost.replaceChildren(row);
      const btn = row.querySelector("button")!;
      btn.onclick = () => a.openStudio?.();
      if (focus) btn.focus({ preventScroll: true });
    } else modelHost?.replaceChildren(
      this.#secrets ? this.#modelRow(off, again) : el(`<p class="s-note">${a.connected() ? t("Loading model…") : t("Connect to Io to see the current model.")}</p>`),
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
    const by = m?.set?.by, who = by === undefined ? undefined : by === S.me ? t("on this device") : by === a.boxId() ? t("on the computer running Io (io model)") : t("on {device}", { device: S.devices.get(by)?.name ?? t("a device that has since been removed") });
    // (in front, the model and who serves it; the door's whole word of it, behind Details: the address, its key, who set it)
    const line = m ? modelLine(m, S.name, Date.now(), who) : t("No model selected for {name}.", { name: S.name });
    const short = modelShort(m), open = this.#det.has("model");
    const lends = m && "own" in m ? m.lends : undefined;
    const said = this.#notes.has("model") ? `<small class="said" role="alert">${esc(this.#notes.get("model"))}</small>` : this.#modelSaid ? `<small class="s-note" role="status">${esc(this.#modelSaid)}</small>` : "";
    const here = normalizeModelUrl;
    const urlOk = (u: string) => {
      if (/^unix:\/\/[a-z0-9][a-z0-9._-]{0,63}(?::\/v1)?$/.test(u)) return true;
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
    const keyHint = (saved: boolean) => saved ? t("Leave blank to keep the saved API key") : "";
    const form = !f ? "" : `<form class="m-form" novalidate>
      <label class="s-title">${t("Model server URL")}<input class="s-in" data-m="url" autocomplete="off" autocapitalize="off" spellcheck="false" inputmode="url" placeholder="https://api.example.com/v1" value="${esc(f.url)}"></label>${
      listed
        ? `<label class="s-title">${t("Model")}<select class="s-in" data-m="name">${
          listed.map((x) => `<option value="${esc(x.id)}"${x.id === f.name ? " selected" : ""}>${esc(x.id)}${x.window ? ` (${t("{count} tokens", { count: x.window.toLocaleString(locale) })})` : ""}</option>`).join("")
        }</select></label>`
        : looked && f.wants
        ? `<label class="s-title">${t("Model ID (optional)")}<input class="s-in" data-m="name" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="${esc(t("Leave blank for the default model"))}" value="${esc(f.name ?? "")}"></label>`
        : ""
    }
      <label class="s-title">${t("API key, if required")}<input class="s-in" data-m="key" type="password" autocomplete="off" spellcheck="false" placeholder="${keyHint(keeps)}"></label>
      <small class="s-note s-warn" data-insecure${transportWarning(here(f.url)) ? "" : " hidden"}>${esc(transportWarning(here(f.url)))}</small>
      <small class="s-note" data-key-notice role="status" hidden></small>${
      place
        ? `<small class="s-note m-where">${esc(place.charAt(0).toUpperCase() + place.slice(1))}. ${esc(t("On this server, programs run by {name} can only access {api}.", { name: S.name, api: apiOf(here(f.url)) }))}${
          keeps && !f.key ? " " + t("A blank API key field keeps the saved key for this URL.") : ""
        }</small>`
        : ""
    }
      <div class="ask-b"><button class="cbtn solid" type="button" data-press="m-use"${off}${busy}>${busy ? t("Checking…") : t("Use")}</button>${
      lends ? `<button class="cbtn ghost" type="button" data-press="m-trial"${off}${busy}>${t("Use trial model")}</button>` : ""
    }<button class="cbtn ghost" type="button" data-press="m-cancel"${busy}>${t("Cancel")}</button></div></form>`;
    const ownObj = m && "own" in m ? m : undefined;
    const ownUrl = ownObj ? ownObj.own : "";
    const ep = ownObj && this.#endpointModels?.url === ownObj.own && !this.#endpointModels.loading ? this.#endpointModels : undefined;
    const quickList = !f && ep && ep.models.length > 1 ? ep.models : undefined;
    const quickVal = quickList
      ? (this.#quickPick && quickList.some((x) => x.id === this.#quickPick) ? this.#quickPick : ownObj!.name ?? quickList[0].id)
      : undefined;
    const quickChanged = !!quickVal && quickVal !== ownObj?.name;
    const quickHtml = !quickList ? "" : `<div class="m-quick"><select class="s-in m-qsel" aria-label="${t("Model on {host}", { host: esc(hostOf(ownUrl)) })}">${
      quickList.map((x) => `<option value="${esc(x.id)}"${x.id === quickVal ? " selected" : ""}>${esc(x.id)}${x.window ? ` (${t("{count} tokens", { count: x.window.toLocaleString(locale) })})` : ""}</option>`).join("")
    }</select><button class="cbtn solid" type="button" data-press="m-quick"${off}${busy}${quickChanged ? "" : " disabled"}>${t("Use")}</button></div>`;
    const row = el(`<div class="m-row" data-k="model"><p class="s-note m-line"><span class="m-now">${esc(short.text)}</span>${short.warn ? `<span class="m-warn">${esc(short.warn)}</span>` : ""}${
      f ? "" : `<button class="s-link" type="button" data-press="m-change"${off}>${m && ("own" in m || "trial" in m) ? t("Switch") : t("Choose")}</button>`
    }</p>${quickHtml}<p class="s-note m-more"><button class="s-link" type="button" data-det="model" aria-expanded="${open}">${t("Details")}</button></p><p class="s-note s-d m-full" data-detof="model"${open ? "" : " hidden"}>${esc(line)}</p>${form}${said}</div>`);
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
      this.#modelSaid = what + " " + t("{name} will restart with this model after the current task.", { name: S.name });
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
              t("Selected {name} at {host}.", { name, host: hostOf(ownObj.own) }),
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
        const before = f.url;
        if (k === "key") {
          const issue = sensitive(input.value);
          if (issue) {
            input.value = f.key = "";
            keyNotice.textContent = issue;
            keyNotice.hidden = false;
            return;
          }
        }
        f[k] = input.value;
        if (k === "key") keyNotice.hidden = true;
        // (the address as it is typed: whether an empty key field keeps the key that address has is said as it changes)
        if (k === "url") {
          const warning = row.querySelector<HTMLElement>("[data-insecure]")!;
          warning.textContent = transportWarning(here(f.url));
          warning.hidden = !warning.textContent;
          const key = row.querySelector<HTMLInputElement>('[data-m="key"]')!;
          key.placeholder = keyHint(kept(f.url));
          // Typed credentials belong only to the unchanged field, including when its previous value was empty.
          if ((f.key || key.value) && before !== f.url) {
            f.key = key.value = "";
            keyNotice.hidden = false;
            keyNotice.textContent = t("Server address changed. Re-enter the API key if needed.");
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
      stale: () => (this.#notes.set("model", a.connected() ? t("Enter the model server URL.") : t("Not connected right now.")), again()),
      act: (p) =>
        void this.#do("model", false, async () => {
          const url = here(f.url), key = f.key || undefined;
          if (key && sensitive(key)) {
            this.#notes.set("model", sensitive(key));
            f.key = "";
            return;
          }
          if (!urlOk(url)) {
            this.#notes.set("model", t("Enter an address like 192.168.1.5:8000 or https://api.example.com/v1."));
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
            if (several) return void (this.#modelSaid = t("Choose one of the {count} models, then select Use.", { count: r.count ?? r.models!.length }));
            if (r.wants && !key && !kept(url)) return void (this.#modelSaid = t("This server requires an API key. Enter it above, then select Use."));
          }
          const name = f.name || undefined;
          set(await a.model(p, { url, ...(name ? { name } : {}), as: f.as!, ...(key ? { key } : kept(url) ? { kept: true } : {}) }, m?.set?.n ?? 0), name ? t("Selected {name} at {host}.", { name, host: hostOf(url) }) : t("Selected the model at {host}.", { host: hostOf(url) }));
        }, again),
    });
    const trial = row.querySelector<HTMLElement>('[data-press="m-trial"]');
    if (trial) {
      onPress(trial, "m-trial", { still: () => a.connected(), stale: again, act: (p) => void this.#do("model", false, async () => set(await a.model(p, { trial: true }, m?.set?.n ?? 0), t("Trial model selected.")), again) });
    }
    return row;
  }

  /** Words put in the composer for the person to read, change and send themselves. */
  #draft(text: string): void {
    const input = $<HTMLTextAreaElement>("input");
    input.value = input.value.trim() ? `${input.value.trimEnd()}\n${text}` : text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    // (where the open file lies over the conversation, it steps aside so the composer can be seen)
    this.showChat();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  /** The next (or previous) block of changes in the open file, brought to the top of its view and marked for a moment. */
  #toChange(dir: 1 | -1): void {
    const body = this.faces.file.querySelector<HTMLElement>(".vbody");
    if (!body) return;
    // (a block: a changed or removed line whose line above is not one)
    const marks = [...body.querySelectorAll<HTMLElement>(".cl.add, .cl.del, .chg")].filter((e) => {
      if (e.closest(".diff-pair") && !e.classList.contains("diff-pair")) return false;
      const p = e.previousElementSibling;
      return !p || !p.matches(".cl.add, .cl.del, .chg");
    });
    if (!marks.length) {
      this.faces.file.querySelector<HTMLButtonElement>('.preview-modes [data-mode="changes"]')?.click();
      return;
    }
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
      this.#dlStatus(t("Select and copy the path below."), { inFile: true });
      const field = document.createElement("input");
      field.readOnly = true;
      field.setAttribute("aria-label", t("File path"));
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
    return !!(this.#modelForm || this.#sure || typed);
  }

  #click(e: MouseEvent): void {
    const target = e.target as HTMLElement;
    if (this.#menu && target.isConnected && !target.closest(".foot")) this.#acctMenu(false);
    if (target === this.settings && !this.#midForm()) {
      this.#closeSettings();
      return;
    }
    const action = target.closest<HTMLElement>("[data-go],[data-enter],[data-file],[data-dl],[data-zip],[data-upload],button[data-theme],button[data-mode],[data-det]");
    if (!action || (!this.box.contains(action) && !this.settings.contains(action))) return;
    if (action.dataset.dl) return void this.#downloadFile(action.dataset.dl, action);
    if (action.dataset.zip) return void this.#downloadFile(action.dataset.zip, action, true);
    if (action.dataset.upload) {
      this.#pickFiles(action.dataset.upload);
      return;
    }
    if (action.dataset.det) {
      // (a line's Details, opened or closed in place: nothing else is drawn again)
      const k = action.dataset.det, open = !this.#det.delete(k) && !!this.#det.add(k);
      for (const d of this.settings.querySelectorAll<HTMLElement>("[data-detof]")) if (d.dataset.detof === k) d.hidden = !open;
      action.setAttribute("aria-expanded", String(open));
      return this.layout();
    }
    if (action.dataset.file) return void this.openPath(action.dataset.file);
    if (action.dataset.enter) return this.#enter({ ...this.#location, segments: [...this.#location.segments, action.dataset.enter] });
    const { theme, mode } = action.dataset;
    if (theme === "sky" || theme === "places" || theme === "horizon") return chooseTheme(theme);
    if (mode === "system" || mode === "light" || mode === "dark") return chooseMode(mode);
    switch (action.dataset.go) {
      case "place-prev": return choosePlace("previous");
      case "place-next": return choosePlace("next");
      case "place-daily": return choosePlace("daily");
      case "prefs":
        this.openPreferences(true);
        return;
      case "all-projects":
        this.#allProjects = !this.#allProjects;
        action.setAttribute("aria-expanded", String(this.#allProjects));
        action.textContent = this.#allProjects ? t("Show less") : t("View all {count}", { count: this.#colors.size });
        this.#filterFiles();
        return;
      case "start-project":
        this.showChat();
        return this.#act.draft("project");
      case "filter":
      case "unfilter":
        return this.#toggleFilter();
      case "discuss":
        if (this.file) {
          this.showChat();
          this.#act.discuss(this.file);
        }
        return;
      case "review":
        if (e.isTrusted) this.review();
        return;
      case "screen":
        return this.screen();
      case "takeover":
        if (e.isTrusted) void this.#takeControl();
        return;
      case "keyboard":
        if (e.isTrusted && this.control) $("desktop-type").focus({ preventScroll: true });
        return;
      case "paste":
        if (e.isTrusted && this.control) this.#insert("", true);
        return;
      case "fit":
      case "actual":
        this.#actual = action.dataset.go === "actual";
        return this.drawScreen();
      case "big":
        this.#big = !this.#big;
        return this.drawScreen();
      case "handback":
        this.#release();
        return this.drawScreen();
      case "stoplead":
        if (e.isTrusted) this.#act.stopLead();
        return;
      case "load-more": return void this.#list(this.#path(), true);
      case "refresh-list": return void this.#list(this.#path());
      case "retry-files":
        if (this.#retryUpload) void this.uploadFilesTo(this.#retryUpload.dir, this.#retryUpload.files);
        return;
      case "shared": return void this.openPath("/shared");
      case "up": return this.#enter(parentFolder(this.#location));
      case "open":
        return this.open();
      case "close-file":
        return this.#closeFile();
      case "reload-file":
        if (this.file) void this.openFile(this.file, true);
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
        return this.#showDevices();
      case "menu-signout":
        this.#acctMenu(false);
        return this.signOutPrompt();
      case "settings-close":
        this.#closeSettings();
        return;
      case "undo":
        // (put in the composer, to be read and changed before it is sent: never sent by this press)
        if (this.file) this.#draft(t("Please undo your last change to {file}", { file: JSON.stringify(this.file) }));
        return;
      case "prev-change":
      case "next-change":
        return this.#toChange(action.dataset.go === "next-change" ? 1 : -1);
      case "copy-path":
        if (this.file) void this.#copyPath(action, this.file);
        return;
    }
  }
}
