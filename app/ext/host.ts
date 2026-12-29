// The session, in the extension's background (SPEC §16): the device's key and its use, the kept record, the one
// connection with the box (and with it the vault, which the client opens by itself when the box says it is locked,
// SPEC §6.9), for every page of the extension at once and with none open; and browser use (browse.ts), whose grant is
// kept here. The pages are views (app/src/remote.ts): the app's page opens a port, is told where this browser is and
// given the box's records this side verified (in pages: a port carries no more than 64 MiB in one message), and asks
// for what the person does by name; the menu and the side panel are glances, told where this browser stands and what
// browser use stands at, and nothing else. A port is taken only from one of the extension's own pages, as the browser
// names it, and never from a tab the agent holds.
// A page is believed that a press was made, and in nothing else (§16, "What signs"): every call is one of a fixed
// table, its arguments are held to that call's own form here before anything is done, and a call that signs or moves
// this browser carries what the page showed (the link's computer and code; the device list as the page had it),
// which must be what this background holds.
// The background is kept while it has something to keep: a beat every 20 s, while a connection is kept, makes one
// call of the extension's API (Firefox keeps an event page for that, and Chromium its worker), beside what the
// connection says by itself; a tab the agent holds keeps Chromium's as well. It is started with the browser
// (runtime.onStartup), and dials if a box is kept.
import { Changed, type Client } from "../../src/core/client.ts";
import { HASH, ID } from "../../src/core/keys.ts";
import { type BrowserInfo, parsePairLink, SAY_MAX } from "../../src/core/wire.ts";
import { carried } from "../src/press.ts";
import { DesktopTakes } from "../src/desktop.ts";
import { CALLS, type Call, type Door, failure, GLANCE, GLANCE_PORT, type Lending, PORT, PRESSED, type State, type ToHost, type ToView } from "../src/remote.ts";
import { Local, Session } from "../src/session.ts";
import type { Site } from "./address.ts";
import { Browse, type Driver, type Happened, type Lender } from "./browse.ts";
import { api, type Port } from "./browser.ts";
import { Debugger } from "./cdp.ts";
import { Scripted } from "./scripted.ts";

/** Put before this script by the build: the service's domain, and in a build for tests the origin that stands for it. */
declare const __IO_OPENER__: Site;

/** The extension's own pages, which may be views of the session: the app's, and the two glances. */
const PAGES = { app: api.runtime.getURL("app.html"), menu: api.runtime.getURL("menu.html"), panel: api.runtime.getURL("panel.html") };
const at = (url: string | undefined, page: string) => !!url && (url === page || url.startsWith(`${page}?`) || url.startsWith(`${page}#`));

const views = new Set<Port>(), glances = new Set<Port>();
// which connection's records each view was given (none: it is given them when one is open)
const given = new WeakMap<Port, Client>();
// the views that show the desktop now, the connection that was told so, and the view that took the desktop over
const watching = new Set<Port>();
const desktopTakes = new DesktopTakes();
let watched: Client | undefined, taker: Port | undefined;

function tell(m: ToView, to?: Port): void {
  for (const p of to ? [to] : views) {
    try {
      p.postMessage(m);
    } catch { /* that view is gone */ }
  }
}

const session = new Session({
  stage: () => moved(),
  // (the order the page's own session keeps: where this browser is, then the records of a connection, then what follows)
  open: () => {
    moved();
    browse.announce();
    // (a new connection knows nothing of who watches the desktop: said again, if a view shows it)
    watched = undefined;
    void watch();
  },
  entry: (_c, log, e) => tell({ t: "entry", log, raw: e.raw }),
  delta: (agent, text, generation, reset) => tell({
    t: "delta",
    agent,
    text,
    ...(generation !== undefined ? { generation } : {}),
    ...(reset !== undefined ? { reset } : {}),
  }),
  agents: (list) => tell({ t: "agents", list }),
  screen: (frame) => {
    if (!desktopTakes.acknowledge(session.client, frame)) tell({ t: "screen", frame });
  },
  door: () => {
    const c = session.client;
    if (c) tell({ t: "door", door: door(c) });
    moved();
  },
  changed: () => moved(),
  said: (text) => tell({ t: "said", text }),
  refused: (text) => tell({ t: "refused", text }),
  studio: (n) => tell({ t: "studio", n }),
  // what the box says of browser use: a call of the agent's, the card that asks, the end of a grant, who lends one
  browse: (m) => browse.call(m.id, m),
  browser: (m) => {
    if ("want" in m) browse.want(m.want ?? null);
    if (m.end) void browse.stop(m.end);
  },
  browsers: (list) => (elsewhere = list, lend()),
});

// ---- browser use: Chromium's debugger, or Firefox's content scripts ----
let elsewhere: BrowserInfo[] = [];
const told = (tab: number, h: Happened) => browse.happened(tab, h);
// (Io's own addresses, where the agent never is: the device, the driver and the page script each hold the rule, web.ts)
const AWAY = { home: __IO_OPENER__.home, origin: __IO_OPENER__.origin };
const driver: Driver = api.debugger
  ? new Debugger(told, AWAY)
  : new Scripted(told, (tab) => browse.ready.then(() => browse.works(tab) ? browse.lending.name : undefined), AWAY);
/** This device's connection with its workspace, as browser use needs it: the one a call came by, a grant is said to. */
const lender = (c: Client): Lender => ({
  box: c.boxId,
  now: () => session.doorNow(),
  lend: (can, grant) => void c.lend(can, grant).catch(() => {}),
  browsed: (id, a) => void c.browsed(id, a).catch(() => {}),
});
const browse: Browse = new Browse(driver, {
  site: AWAY,
  // (a connection as a member of its workspace: a device that only waits to be let in somewhere lends nothing there)
  box: () => {
    const c = session.client;
    return c && session.under.at === "member" ? lender(c) : undefined;
  },
  open: () => connected(),
  told: () => lend(),
});
/** Whether a tab is one the agent holds (the opener never leads one to the app's page: background.ts). */
export const holds = (tab: number): boolean => browse.holds(tab);
/**
 * A pairing link that was opened as an address (background.ts): once what this browser keeps is read, the question a
 * pasted link raises, and nothing more. What is not a link's form is dropped without a word: it was nobody's paste.
 */
export function carry(text: string): void {
  try {
    parsePairLink(text);
  } catch {
    return;
  }
  void loaded.then(() => session.offer(text));
}
/** What Io's own page says in a tab the agent holds, where no press is taken. */
const heldTab = () => `${browse.lending.name} was using this tab. While she may use this browser, Io takes no press from it: use Io in another tab, or stop her first.`;

/**
 * What a view shows of browser use. Io's own page in a tab the agent holds (a step back in the tab's own history can
 * bring that about) says there why it takes no press.
 */
function lending(port?: Port): Lending {
  const me = session.client?.me.id, l = browse.lending, tab = port?.sender?.tab?.id;
  return { ...l, note: tab !== undefined && browse.holds(tab) ? heldTab() : l.note, elsewhere: elsewhere.filter((b) => b.device !== me).map((b) => ({ device: b.device, name: b.name, left: b.left, task: b.task })) };
}
function lend(): void {
  for (const p of [...views, ...glances]) tell({ t: "lend", lending: lending(p) }, p);
  const l = browse.lending;
  void api.action.setTitle({ title: l.grant ? `${l.name} may use this browser with Io` : "Io" }).catch(() => {});
}

/** The tab that shows the app (the first, if there are several), or a new one. */
async function showApp(): Promise<void> {
  const mine = (await api.tabs.query({})).find((t) => at(t.url, PAGES.app));
  if (mine?.id === undefined) return void await api.tabs.create({ url: PAGES.app });
  await api.tabs.update(mine.id, { active: true });
  if (mine.windowId !== undefined) await api.windows?.update(mine.windowId, { focused: true });
}

function door(c: Client): Door {
  const shown = c as Client & { unlockingDevices?: readonly string[]; freshContext?: boolean };
  return {
    confirmed: { ...c.confirmed },
    standing: c.standing,
    ...(shown.unlockingDevices ? { unlockingDevices: shown.unlockingDevices } : {}),
    ...(shown.freshContext ? { freshContext: true } : {}),
    ahead: session.doorNow() - Date.now(),
  };
}
/** The records of an open connection cross in pages of about this many characters. */
const PAGE = 1 << 20;
/**
 * Gives a view the connection that is open: who this device is there, then both logs as this side verified them, the
 * device list first, in pages, and last the word that they are all there (the view draws from then on).
 */
function give(c: Client, to: Port): void {
  given.set(to, c);
  tell({ t: "open", me: { id: c.me.id, pub: c.me.pub }, boxId: c.boxId, agents: c.agents, door: door(c) }, to);
  for (const log of ["box", "chat"] as const) {
    let raws: string[] = [], size = 0;
    for (const e of c.entries[log]) {
      if (raws.length && size + e.raw.length > PAGE) (tell({ t: "records", log, raws }, to), raws = [], size = 0);
      raws.push(e.raw);
      size += e.raw.length;
    }
    if (raws.length) tell({ t: "records", log, raws }, to);
  }
  tell({ t: "opened" }, to);
}
/**
 * A connection is open and its logs are in: what a view shows as connected. It is the connection's to say, whatever
 * question about a pasted link stands over it (the stage a view is shown is the question then).
 */
function connected(): boolean {
  const s = session.under;
  return !!session.client && s.at === "member" && s.link === "open";
}
function state(): ToView {
  const r = session.rec, s = session.stage, quiet = session.quiet();
  const now: State = {
    stage: s,
    belongs: r && { joining: r.joining && { link: r.joining.link }, box: r.box && { boxId: r.box.boxId, relay: r.box.relay }, parted: r.parted, setup: !!r.setup },
    how: r?.how,
    promised: session.promised,
    confirmed: session.confirmed,
    opened: session.opened,
    silent: quiet ? Date.now() - quiet : 0,
    name: session.name,
    connected: connected(),
    hasStudio: session.hasStudio,
  };
  return { t: "state", state: now };
}
/** What a glance is told of where this browser is: the stage's kind, and whether it is connected. No link, no code, no key. */
function glance(): ToView {
  const s = session.stage;
  return { t: "state", state: { stage: s.at === "member" ? { at: "member", link: s.link } : { at: s.at } } } as unknown as ToView;
}

/**
 * Where this browser is has changed, or may have: browser use is held to it (a grant given on another workspace ends;
 * the card and the list of who lends elsewhere go with the connection they came by), every view and glance is told,
 * and a view that holds no records of the open connection is given them.
 */
function moved(): void {
  const s = session.under, c = session.client;
  // (while what this browser keeps is being read, nothing is known of where it is)
  if (s.at !== "loading") browse.at(["none", "cannot", "claiming", "removed", "parted"].includes(s.at) ? undefined : session.rec?.box?.boxId);
  if (!connected()) {
    desktopTakes.cancel();
    taker = undefined;
    browse.want(null);
    if (elsewhere.length) (elsewhere = [], lend());
  }
  tell(state());
  for (const p of glances) tell(glance(), p);
  if (c && connected()) for (const p of views) if (given.get(p) !== c) give(c, p);
}

/** The desktop is watched while a view that shows it is open, and by nobody else: said to the box as that changes. */
function watch(): Promise<void> | undefined {
  const c = session.client, on = watching.size > 0;
  if (!c || on === (watched === c)) return;
  watched = on ? c : undefined;
  return c.watchScreen(on);
}

// ---- what a page may ask: each call's own form ----
type Is = (v: unknown) => boolean;
const text = (most: number): Is => (v) => typeof v === "string" && v.length <= most;
const flag: Is = (v) => typeof v === "boolean";
const maybe = (is: Is): Is => (v) => v === undefined || is(v);
const whole = (least: number, most: number): Is => (v) => Number.isSafeInteger(v) && (v as number) >= least && (v as number) <= most;
const hash: Is = (v) => typeof v === "string" && HASH.test(v);
const id: Is = (v) => typeof v === "string" && ID.test(v);
/** An object with these fields and no other (`?`: one that may be left out). */
const fields = (of: Record<string, Is>): Is => (v) => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return Object.keys(o).every((k) => !k.endsWith("?") && (Object.hasOwn(of, k) || Object.hasOwn(of, `${k}?`))) && Object.entries(of).every(([k, is]) => k.endsWith("?") ? o[k.slice(0, -1)] === undefined || is(o[k.slice(0, -1)]) : is(o[k]));
};
const list = (is: Is, most: number): Is => (v) => Array.isArray(v) && v.length <= most && v.every(is);
const either = (...of: Is[]): Is => (v) => of.some((is) => is(v));
const point = { x: whole(-1, 32767), y: whole(-1, 32767) };
const seatBinding = either(
  fields({ kind: (v) => v === "own-login" }),
  fields({ kind: (v) => v === "provider", providerId: text(64), model: text(200) }),
);
const subsubPool = fields({
  count: whole(0, 64),
  providerId: text(64),
  model: text(200),
  "harness?": (v) => v === "dsh" || v === "acp",
  "label?": text(128),
});
const KNOWN_SEAT = new Set(["id", "agent", "label", "color", "binding", "subsub"]);
const BAD_KEY = new Set(["__proto__", "constructor", "prototype"]);
const seatShape: Is = (v) => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (!text(64)(o.id) || !text(64)(o.agent) || !maybe(text(128))(o.label) || !maybe(whole(0, 7))(o.color) || !seatBinding(o.binding) || !maybe(subsubPool)(o.subsub)) return false;
  const extra: Record<string, unknown> = {};
  let extraCount = 0;
  for (const [k, val] of Object.entries(o)) {
    if (KNOWN_SEAT.has(k) || val === undefined) continue;
    if (BAD_KEY.has(k) || k.length > 64 || ++extraCount > 16) return false;
    extra[k] = val;
  }
  if (extraCount > 0) {
    try {
      if (JSON.stringify(extra).length > 4096) return false;
    } catch {
      return false;
    }
  }
  return true;
};
const graphShape = fields({
  id: text(64),
  name: text(128),
  orchestrator: fields({ providerId: text(64), model: text(200) }),
  subagents: list(seatShape, 16),
  "updatedAt?": whole(0, Number.MAX_SAFE_INTEGER),
  "updatedBy?": text(128),
});
/**
 * The arguments each call takes after its press, if it takes one: their kinds and bounds, and nothing beside them.
 * What the session and the client then make of them is theirs; nothing reaches either in another form.
 */
const FORMS: Record<Call, Is[]> = {
  wake: [flag],
  offer: [text(4096), maybe(text(32))],
  stay: [],
  go: [fields({ box: id, code: text(128), "name?": text(32) })], // the link the page showed its question for
  again: [],
  back: [],
  claim: [text(64)],
  savedRecovery: [],
  choose: [hash], // the answer the person chose, of several
  checkNumbers: [text(32)],
  closeCheck: [],
  forget: [],
  decide: [hash, flag, maybe(whole(1, 10080)), maybe(text(128))], // (for a window: the device list as the page had it)
  revoke: [hash],
  giveSecret: [hash, text(16384)],
  secrets: [],
  forgetSecret: [text(64)],
  // (the person's press for the box's model, SPEC §18: the agent's card by its entry, the trial alone, or a model
  // from the settings with one key at most; and the number of the choice the page showed as in effect, where it
  // showed one. A look is an address and a name: it carries no key, and nothing that would set anything)
  model: [
    either(
      fields({ ask: hash }),
      fields({ trial: (v) => v === true }),
      fields({ url: text(2000), "name?": text(200), as: text(45), "key?": text(4096), "secret?": text(64), "kept?": (v) => v === true }),
    ),
    maybe(whole(0, Number.MAX_SAFE_INTEGER)),
    maybe(flag),
  ],
  lookModel: [fields({ "url?": text(2000), "providerId?": text(64), "name?": text(200) })],
  studio: [],
  saveProvider: [
    fields({ "id?": text(64), label: text(128), url: text(2000), "as?": text(45), "key?": text(4096), "secret?": text(64), "clearKey?": flag }),
    whole(0, Number.MAX_SAFE_INTEGER),
    maybe(flag),
  ],
  removeProvider: [text(64), whole(0, Number.MAX_SAFE_INTEGER)],
  saveGraph: [graphShape, fields({ "activate?": flag, shown: whole(0, Number.MAX_SAFE_INTEGER), "fresh?": flag })],
  activateGraph: [text(64), whole(0, Number.MAX_SAFE_INTEGER), maybe(flag)],
  deleteGraph: [text(64), whole(0, Number.MAX_SAFE_INTEGER)],
  remove: [id, text(128)], // the device, and the device list as the page had it
  pair: [],
  submitLetNote: [text(16_384)],
  say: [text(SAY_MAX), maybe(list(text(130), 16)), maybe(text(40)), maybe(text(32))],
  stop: [maybe(text(200))],
  answer: [hash, list(list(whole(0, 64), 16), 8)],
  // (file calls from a view: list/read/write plus member-only chunk/zip/put transfers; 4 MiB matches files.ts & wire.ts)
  files: [
    (v) => v === "list" || v === "read" || v === "write" || v === "chunk" || v === "zip" || v === "put",
    text(4096),
    maybe(text(4 << 20)),
    maybe(text(128)),
    maybe(text(40)),
    maybe(whole(0, Number.MAX_SAFE_INTEGER)),
    maybe(whole(1, 2 << 20)),
  ],
  watchScreen: [maybe(flag)],
  screenInput: [either(
    fields({ type: (v) => v === "click" || v === "move" || v === "down" || v === "up", ...point, "button?": whole(1, 3) }),
    fields({ type: (v) => v === "scroll", ...point, dy: whole(-100_000, 100_000) }),
    fields({ type: (v) => v === "key", key: text(40) }),
    fields({ type: (v) => v === "text", text: text(4096) }),
    fields({ type: (v) => v === "take" || v === "release" }),
  )],
  lend: [flag],
  notNow: [],
  stopBrowser: [],
  take: [],
  handBack: [],
  showTab: [],
  showApp: [],
  agentName: [text(64)],
};

/** One call of a view's, by name: the session's own, its open connection's, or browser use's. */
function run(port: Port, call: Call, args: unknown[]): Promise<unknown> | unknown {
  const c = session.client;
  switch (call) {
    case "lend":
      return browse.lend(args[1] === true);
    case "notNow":
      browse.notNow();
      return c?.notNow();
    case "stopBrowser":
      // (this browser's own grant ends here first; one lent on another device, by that device, when the box tells it:
      // with no connection that word reaches nobody, and the page is told so)
      if (browse.lending.grant) return browse.stop("the person");
      if (!c || !connected()) throw new Local("Not connected to your workspace right now.");
      return c.stopBrowser();
    case "take":
    case "handBack":
      return browse.tab === undefined ? undefined : browse.take(browse.tab, call === "handBack");
    case "showTab":
      return browse.show();
    case "showApp":
      return showApp();
    case "agentName":
      browse.name = String(args[0] ?? "");
      return lend();
    // what was shown is carried with the press, and must be what this background holds (§16, "What signs")
    case "go": {
      const s = session.stage, shown = args[1] as { box: string; code: string; name?: string };
      if (s.at !== "asked" || s.link.box !== shown.box || s.link.code !== shown.code || s.name !== shown.name) throw new Changed();
      return session.go(args[0] as never, shown.name);
    }
    case "remove":
      if (!c) throw new Local("Not connected to your workspace right now.");
      if (args[2] !== c.roster.after) throw new Changed();
      return session.remove(args[0] as never, args[1] as string);
    case "decide":
      if (args[3] !== undefined && args[4] !== c?.roster.after) throw new Changed();
      return session.decide(args[0] as never, args[1] as string, args[2] as boolean, args[3] as number | undefined);
    // the desktop is watched by the views that show it: the box is told when the first comes and the last goes
    case "watchScreen":
      if (args[0] === false) watching.delete(port);
      else watching.add(port);
      return watch();
    case "screenInput": {
      if (!c) throw new Local("Not connected to your workspace right now.");
      const type = (args[0] as { type: string }).type;
      if (type === "take") {
        if (taker && taker !== port) return { granted: false };
        taker = port;
        return desktopTakes.take(c);
      }
      if (taker !== port || (desktopTakes.pending && type !== "release")) return;
      if (type === "release") {
        desktopTakes.cancel();
        taker = undefined;
      }
      return c.screenInput(args[0] as never);
    }
  }
  if (["say", "stop", "answer", "files"].includes(call)) {
    if (!c) throw new Local("Not connected to your workspace right now.");
    return (c as unknown as Record<string, (...a: unknown[]) => unknown>)[call](...args);
  }
  // (the two calls about the box's model, SPEC §18, are made here from their named fields: nothing else a page
  // hands over rides along into what this device signs, and the trial is never chosen beside anything)
  const s = session as unknown as Record<string, (...a: unknown[]) => unknown>;
  return s[call].apply(session, args);
}

/** Read-only calls still safe from an Io view opened in an agent-held tab; all mutating calls are refused. */
const HELD_TAB_READONLY = new Set<Call>(["wake", "secrets", "studio", "lookModel", "watchScreen", "showTab", "showApp"]);

async function heard(port: Port, m: ToHost, isGlance: boolean): Promise<void> {
  if (!m || m.t !== "call" || !Number.isSafeInteger(m.id) || !CALLS.includes(m.call) || !Array.isArray(m.args)) return;
  if (isGlance && !GLANCE.has(m.call)) return tell({ t: "re", id: m.id, ok: false, error: { kind: "Error", message: "not from this page" } }, port);
  // (what a page left out crosses as null, JSON having no undefined: it is left out again, and never taken for a value)
  const args = m.args.map((a) => a === null ? undefined : a);
  try {
    const pressed = PRESSED.has(m.call), rest = pressed ? args.slice(1) : args, form = FORMS[m.call];
    // Never accept any mutating/signing/interactive call from a tab currently held by browser use (Hunter A #6).
    const tabId = port.sender?.tab?.id;
    if (tabId !== undefined && browse.holds(tabId) && !HELD_TAB_READONLY.has(m.call)) {
      throw new Local(heldTab());
    }
    if (pressed) {
      if ((args[0] as { press?: unknown })?.press !== true) throw new Error("nothing is signed without a press on its own control");
      args[0] = carried();
    }
    // (held to the call's own form before anything is done: their kinds, their bounds, nothing beside them)
    if (rest.length > form.length || !form.every((is, i) => is(rest[i]))) throw new Error("that is not what this call takes");
    const value = await run(port, m.call, args);
    tell({ t: "re", id: m.id, ok: true, value: value === undefined ? undefined : JSON.parse(JSON.stringify(value)) }, port);
  } catch (e) {
    tell({ t: "re", id: m.id, ok: false, error: failure(e) }, port);
  }
}

api.runtime.onConnect.addListener((port) => {
  // (only a page of this extension's own, at one of its addresses, as the browser says: never a content script)
  const s = port.sender, own = s?.id === api.runtime.id && (s.frameId === undefined || s.frameId === 0);
  const isGlance = port.name === GLANCE_PORT && own && (at(s!.url, PAGES.menu) || at(s!.url, PAGES.panel));
  if (!isGlance && !(port.name === PORT && own && at(s!.url, PAGES.app))) return port.disconnect();
  (isGlance ? glances : views).add(port);
  port.onDisconnect.addListener(() => {
    views.delete(port);
    glances.delete(port);
    // (the page that showed the desktop is gone: nobody watches it through this port, and it is handed back if that
    // page had taken it over)
    if (watching.delete(port)) void watch()?.catch(() => {});
    if (taker === port) {
      desktopTakes.cancel();
      taker = undefined;
      void session.client?.screenInput({ type: "release" }).catch(() => {});
    }
  });
  port.onMessage.addListener((m) => void heard(port, m as ToHost, isGlance));
  tell(isGlance ? glance() : state(), port);
  tell({ t: "lend", lending: lending(port) }, port);
  const c = session.client;
  if (!isGlance && c && connected()) give(c, port);
});

// Stop from the keyboard (the browser's own surface: no page can take it), and the notification that asks
api.commands?.onCommand.addListener((name) => void (name === "stop-cora" && browse.stop("the person")));
api.notifications?.onClicked.addListener((id) => void (id === "io-want" && showApp()));

// started with the browser: a box that is kept is dialed then, with no page of Io's open
api.runtime.onStartup.addListener(() => {});
api.runtime.onInstalled.addListener(() => {});
// the beat: while there is a connection to keep (whatever question stands over it), the browser is given a reason to
// keep this background
setInterval(() => {
  if (session.client || ["member", "joining", "connecting", "claiming"].includes(session.under.at)) void api.runtime.getPlatformInfo().catch(() => {});
}, 20_000);

const loaded = session.load();
