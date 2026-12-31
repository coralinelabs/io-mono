// Io in the browser: the page. It puts the parts together and owns none of what matters: which box this browser is on
// and everything that signs is the session's (session.ts); a press that signs is a control's (press.ts); what is shown
// of the logs is worked out without a page (model.ts) and drawn by the views (chat.ts, island.ts, gate.ts). Here: what
// the session says goes to the views, and the composer.
import { ModelStudio, studioRPC } from "./studio.ts";
import type { ModelStudioState } from "./studio_types.ts";
import { modelLabel, workerCount } from "./studio_graph.ts";
import { CLIENT_NAME } from "./client_name.ts";
import { arrived, bookmark } from "./arrival.ts";
import { announcement } from "./announcements.ts";
import { createAttachmentPreview, isAudioAttachment } from "./attachment_preview.ts";
import { createLibrary } from "./library.ts";
import { libraryIndex } from "./library_search.ts";
import { forgetPins, libraryPins } from "./library_pins.ts";
import { createShortcuts, shortcutsKey } from "./shortcuts.ts";
import { createPalette } from "./palette.ts";
import { type PaletteItem, pendingDecisions, searchPalette } from "./palette_search.ts";
import { chooseMode, initAppearance } from "./appearance.ts";
import { RemoteSession } from "./remote.ts";
import { Said } from "../../src/core/client.ts";
import { fingerprint, idOf } from "../../src/core/keys.ts";
import type { Entry } from "../../src/core/log.ts";
import { ChatView, hhmm, type Now } from "./chat.ts";
import { type Command, CommandMenu, ModelPicker, parse, said } from "./commands.ts";
import { acceptsAttachments, bytesToBase64, formatSize, uploadFile, UPLOAD_MAX_BYTES } from "./files.ts";
import { gate, gateSays } from "./gate.ts";
import { ICON } from "./icons.ts";
import { initFind } from "./find.ts";
import { Island } from "./island.ts";
import { DesktopTakes } from "./desktop.ts";
import { asking, Conversation, type DeviceNote, removal, windows, working } from "./model.ts";
import { drawLend } from "./lend.ts";
import { drawNumbers } from "./numbers.ts";
import { $, el, html, S } from "./page.ts";
import { explain, Local, Session, type SessionEvents, type SessionLike, type Shown } from "./session.ts";
import * as store from "./store.ts";
import { addressOf, EXTENSION, nameIn } from "./target.ts";
import { contextWindow } from "./studio_team.ts";
import { timedSteps } from "./timelines.ts";
import { Preview, recentSteps } from "./preview.ts";
import { reviewDestination, type Destination } from "./destination.ts";
import { spend, type Press } from "./press.ts";
import type { ModelPress } from "./session.ts";
import { hostOf } from "./text.ts";
import { t as translate, locale } from "./i18n.ts";
import { composing } from "./ime.ts";
import { sensitive, scanFile } from "./sensitive.ts";
import { esc } from "./text.ts";

// Io is its own page, never a part of another: inside a frame, someone else's page decides what sits over the
// buttons that sign. Checked before the key is loaded or anything is shown.
if (globalThis.top !== globalThis.self) {
  document.documentElement.textContent = "";
  throw new Error("Io does not run inside another page");
}

// Only the shipped shell has static labels. Never translate messages, filenames or user data.
for (const node of document.querySelectorAll<HTMLElement>("[aria-label],[title],[placeholder]")) {
  for (const attr of ["aria-label", "title", "placeholder"]) {
    const value = node.getAttribute(attr);
    if (value) node.setAttribute(attr, translate(value));
  }
}
for (const node of document.querySelectorAll(".cmd-filter, #model-name, #add-agent")) node.textContent = translate(node.textContent ?? "");

// What is on screen: the conversation as it was last read whole, and the client it was read from. They stay while a
// connection is down (nothing can be pressed then) and are replaced together when the next one has read everything.
let conv = new Conversation(), shown: Shown | undefined;
let boxSeq = -1; // how far the device list has been taken in here
let lefts: DeviceNote[] = []; // removals, to say which of them the workspace's door has not confirmed yet
let work: Promise<unknown> = Promise.resolve(); // the device list's entries, in their order
let away = 0; // since when there has been no connection
/** How long a connection may be gone before the pill says "Reconnecting…" (a blip shows nothing). */
const BLIP = 6000;
/** How long before one that is still gone is said beside the pill, with the way to try now. */
const LASTS = 30_000;
const prints = new Map<string, string>(); // each device's fingerprint, by id
const online = () => !!shown && session.client === shown;
const at = (): Now | undefined => shown && { logs: shown, now: session.doorNow(), confirmed: session.confirmed, live: online() };
const live = (): Shown => session.client ?? (() => {
  throw new Local(translate("Io is offline. Try again once it reconnects."));
})();
const day = (t: number) => new Date(t).toLocaleDateString(locale, { day: "numeric", month: "short" });

// ---- the session: which box, and what it says ----
const desktopTakes = new DesktopTakes();
let wanted = wantedName(); // a name the address brought: used once, and only by a browser that has nothing
// (the served page holds the session itself; the extension's page is a view of the one its background holds, §16)
const views: SessionEvents = {
  studio: (n) => {
    if (online() && (!studioState || studioState.n < n)) {
      void readStudio().then((state) => {
        if (state) studio?.external(state);
      }).catch(() => {}); // A subsequent open always does a fresh read.
    }
  },
  stage: (s) => {
    if (!online()) desktopTakes.cancel();
    // signed out, moved, or never in: nothing of a box stays on this page
    if (!["member", "asked", "joining", "failed", "update"].includes(s.at) && shown) leaveWorkspace();
    // (and said beside the pill once it has lasted: looked at again then, whatever else happens meanwhile)
    if (s.at === "member" && s.link !== "open" && !away) (away = Date.now(), setTimeout(status, BLIP + 50), setTimeout(status, LASTS + 50));
    // (while nothing comes through, what the harness said last is not what the agents do now: nobody is shown working)
    if ((s.at !== "member" || s.link !== "open") && (S.agents.length || S.live.size)) (S.agents = [], S.live.clear(), chat.live());
    // (a gate is the whole screen: the island folds and the settings close under it, with whatever they said)
    if (s.at !== "member" && s.at !== "loading") island.rest();
    if (s.at !== "member") { palette.close(); library.close(); shortcuts.close(); attachmentPreview.close(); clearDrop(); }
    gate(s, session, wanted);
    palette.refresh();
    // (a question about a link that came with the name stands over the first screen for a moment: the name waits for it)
    if (s.at !== "asked" && s.at !== "loading") wanted = "";
    status();
    syncSend();
    chat.tick();
    island.connection();
    library.refresh();
    island.refreshActivity();
    views.lend?.();
    island.drawDevices();
  },
  open: async (c) => {
    if (shown && (shown.boxId !== c.boxId || shown.me.id !== c.me.id)) leaveWorkspace();
    // every device the list ever named, and who was let in or out when: read from the list itself
    const notes: DeviceNote[] = [];
    S.devices.clear();
    S.me = c.me.id;
    for (const e of c.entries.box) (await device(e, notes), boxSeq = e.seq);
    lefts = notes.filter((n) => n.what === "left");
    conv = Conversation.from(c.entries.chat, c.chat, notes);
    const epoch = bookmark(c, -1).epoch;
    if (epoch !== pinEpoch) {
      if (pinEpoch !== undefined) void forgetPins(c.boxId, pinEpoch);
      library.close();
      pins = undefined;
      pinEpoch = epoch;
    }
    shown = c;
    if (!arrival.hidden) clearArrival();
    away = 0;
    note(""); // (what was said of a connection that was down is over: the words are still in the composer)
    S.agents = c.agents;
    S.live.clear();
    stream.reset();
    chat.renderAll(true);
    library.refresh();
    // (what was on its way and is in the records now has arrived: it is drawn there)
    const kept = new Set(c.entries.chat.map((e) => e.body.type === "say" ? e.body.ref : undefined));
    for (let i = outbox.length - 1; i >= 0; i--) if (kept.has(outbox[i].ref)) outbox.splice(i, 1);
    for (const [k, v] of retry) if (kept.has(v.ref)) retry.delete(k);
    chat.pending(outbox.map(shownOut));
    // (and typing goes to the composer at once, where the screen is not one for fingers, whose keyboard would cover
    // it: also a moment later, as the composer may still be hidden with the gate in the instant this comes)
    const typing = () => document.activeElement === document.body && !matchMedia("(pointer: coarse)").matches && input.focus({ preventScroll: true });
    typing();
    setTimeout(typing, 120);
    if (island.state === "open" || island.state === "screen") void c.watchScreen(true);
    if (island.state === "open") island.open();
    island.connection();
    views.lend?.();
    status();
    syncSend();
    void marks(c);
    void island.refreshModel();
    void readStudio().catch(() => {}); // the picker and Settings offer retry on demand
  },
  entry: (c, log, e) => {
    if (c !== shown) return;
    if (log === "box") return void (e.seq > boxSeq && (boxSeq = e.seq, work = work.then(() => listed(c, e))));
    if (e.seq <= conv.last.seq) return; // (it was read with the rest)
    // (your own words, on their way until now: the entry takes their place)
    const ref = e.body.type === "say" && e.by.kind === "you" && e.by.device === S.me ? e.body.ref : undefined, sent = ref ? outbox.findIndex((m) => m.ref === ref) : -1;
    if (sent >= 0) (outbox.splice(sent, 1), chat.pending(outbox.map(shownOut)));
    if (ref) for (const [k, v] of retry) if (v.ref === ref) retry.delete(k);
    const before = conv.turns.at(-1), was = conv.answering(), t = conv.add(e, c.chat);
    // what an agent was saying is no longer being said once it is said, or once it was stopped
    // (a side command reply like /goal status lands on its own command turn without clearing the lead's live draft on an earlier turn)
    if (e.body.type === "say" && e.by.kind === "agent") {
      if (!(e.by.name === "lead" && was && t !== was && conv.answering() === was)) S.live.delete(e.by.name);
      island.refreshOpen();
    }
    else if (e.body.type === "stop") S.live.delete(e.body.target);
    else if (e.body.type === "kept") void island.loadSecrets(); // (Settings lists what is kept, if open)
    else if (e.body.type === "activity" && e.body.path) island.refreshOpen(e.body.path);
    else if (e.body.type === "ended") island.refreshOpen();
    // A replacement, a stop or a written reply can also close cards in earlier, queued turns.
    const changed = new Set([before, was, conv.answering()]);
    for (const a of c.chat.asks.values()) if (a.end?.seq === e.seq) changed.add(conv.cards.get(a.hash));
    for (const x of changed) if (x && x !== t) chat.update(x, false);
    chat.update(t);
    // Only new verified entries reach here. Repainting, replaying history and
    // streaming draft tokens must never read the transcript aloud.
    if (!document.hidden && !(e.body.type === "say" && was && t !== was && conv.answering() === was)) {
      const notice = announcement(e, at());
      if (notice) $(notice.region).replaceChildren(notice.message);
    }
    island.refreshActivity();
    palette.refresh();
    library.refresh();
    status();
  },
  delta: (agent, text, generation, reset) => {
    if (agent !== "lead" || !online()) return; // only the lead's words are shown as they come
    // (kept from its beginning, up to a size no message has: what is being said is a preview, the message comes as an entry)
    const all = stream.append(conv.answering()?.n, S.live.get(agent), text, generation, reset);
    if (all === undefined) return;
    S.live.set(agent, all);
    frame ||= requestAnimationFrame(() => (frame = 0, chat.live()));
  },
  agents: (list) => {
    // what an agent was saying is over when it stops working (not whenever a list comes that calls it idle)
    for (const a of list) if (a.state !== "working" && working(S.agents, a.name)) S.live.delete(a.name);
    S.agents = list;
    island.refreshActivity();
    chat.live();
    status();
    syncSend();
  },
  screen: (f) => {
    if (!desktopTakes.acknowledge(session.client, f)) island.frame(f);
  },
  refused: (text) => island.refused(text),
  door: () => (status(), chat.tick(), island.drawDevices()),
  changed: () => (status(), island.drawDevices()),
  said: (text) => void (gateSays(text) || note(text)),
};
const session: SessionLike = EXTENSION ? new RemoteSession(views) : new Session(views);

document.body.append(el('<dialog class="studio" id="studio" aria-labelledby="gs-title"></dialog>'));
$("team-state").after(el('<button type="button" id="team-graph" hidden aria-haspopup="dialog" aria-controls="mpick"><span></span><svg viewBox="0 0 16 16"><path d="M4 6l4 4 4-4"/></svg></button>'));

// Keep the legacy single-model client intact when the connected bridge has no studio.
const bridge = studioRPC(session);
let studioState: ModelStudioState | undefined;
let studioUnsupported = false;
const studio = bridge && new ModelStudio($<HTMLDialogElement>("studio"), bridge, studioChanged);

function graphSummary() {
  if (!bridge || bridge.hasStudio === false || studioUnsupported) return;
  const graph = studioState?.graphs.find((g) => g.id === studioState!.activeGraphId);
  if (!graph) return { name: translate("Model Studio"), summary: studioState ? translate("Set up a provider and graph") : translate("Graphs and providers") };
  const n = graph.subagents.length, count = workerCount(graph);
  return { name: graph.name, summary: [modelLabel(graph.orchestrator.model), n ? n === 1 ? translate("1 subagent") : translate("{n} subagents", { n }) : "",
    count ? count === 1 ? translate("1 worker") : translate("{n} workers", { n: count }) : ""].filter(Boolean).join(" · ") };
}

function studioChanged(next: ModelStudioState): void {
  if (studioState && next.n < studioState.n) return;
  studioState = next;
  island.refreshActivity();
  const graph = graphSummary();
  if (!graph) return;
  $("model-name").textContent = graph.name;
  $("choose-model").title = `${graph.name} · ${graph.summary} — ${translate("Switch graph or model")}`;
  $("team-graph").hidden = false;
  $("team-graph").querySelector("span")!.textContent = graph.name;
  island.studioChanged();
}

async function readStudio(): Promise<ModelStudioState | undefined> {
  if (!bridge || bridge.hasStudio === false || studioUnsupported || !online()) return;
  const here = visit;
  try {
    const next = await bridge.studio();
    if (visit !== here || !online()) return;
    if (!next) studioUnsupported = true;
    else studioChanged(next);
  } catch (e) {
    if (visit !== here) return;
    if ((e as { code?: string })?.code !== "unsupported") throw e;
    studioUnsupported = true;
  }
  if (studioUnsupported) island.studioChanged();
  return studioState;
}

async function openStudio(tab: "graphs" | "providers" = "graphs"): Promise<void> {
  const here = visit, fromSettings = island.settings.open;
  const origin = fromSettings ? document.getElementById("open-studio") : document.getElementById("choose-model");
  if (!online()) return note(translate("Reconnect to edit models."));
  island.setStudioError("");
  const loadingBtn = fromSettings ? document.getElementById("open-studio") : null;
  const prevLabel = loadingBtn?.innerHTML;
  if (loadingBtn) {
    loadingBtn.setAttribute("aria-busy", "true");
    loadingBtn.textContent = translate("Opening…");
  }
  // An outstanding read does not own navigation after the next user action.
  const intent = new AbortController();
  const cancel = () => intent.abort();
  document.addEventListener("pointerdown", cancel, { capture: true, signal: intent.signal });
  document.addEventListener("keydown", cancel, { capture: true, signal: intent.signal });
  try {
    const state = await readStudio();
    if (here !== visit || !online() || intent.signal.aborted || island.settings.open !== fromSettings) return;
    if (studioUnsupported) return island.switchModel();
    if (state) studio?.open(state, tab, origin ?? undefined);
  } catch {
    if (!intent.signal.aborted && here === visit) {
      const msg = translate("Couldn’t load Model Studio. Try again.");
      if (island.settings.hidden) note(msg);
      else island.setStudioError(msg);
    }
  } finally {
    if (loadingBtn && loadingBtn.isConnected && prevLabel !== undefined) {
      loadingBtn.removeAttribute("aria-busy");
      html(loadingBtn, prevLabel);
    }
    intent.abort();
  }
}

// ---- after a setup by a note: the card that takes the six numbers the installer ended with (numbers.ts) ----
const numbersBox = el(`<section class="lend in-app" id="numbers" hidden aria-live="polite"></section>`);
$("composer").before(numbersBox);
let matched = 0; // (a match is said for a moment before the card goes)
function drawCheck(): void {
  const how = session.rec?.how, check = how && "name" in how ? how.check : undefined;
  if (session.stage.at !== "member" || (check !== "open" && Date.now() >= matched)) return void (numbersBox.hidden = true, html(numbersBox, ""));
  if (!numbersBox.hidden) return; // (drawn: what is typed there stays)
  numbersBox.hidden = false;
  drawNumbers(numbersBox, {
    check: async (text) => {
      matched = Date.now() + 2500;
      try {
        const same = await session.checkNumbers(text);
        if (same) setTimeout(drawCheck, 2600);
        else matched = 0;
        return same;
      } catch (error) {
        matched = 0;
        throw error;
      }
    },
    leave: (p) => session.forget(p),
    close: () => void session.closeCheck().then(() => {
      if (!matchMedia("(pointer: coarse)").matches && document.activeElement === document.body) input.focus({ preventScroll: true });
    }).catch(() => note(translate("Couldn’t dismiss the check. Please try again."))),
  });
}

// ---- browser use (the extension only): the card that asks to lend this browser, and while it is lent, the line that says so ----
const lendBox = el(`<section class="lend in-app" id="lend" hidden aria-live="polite"></section>`);
if (session instanceof RemoteSession) {
  const remote = session;
  $("composer").before(lendBox); // (above the composer, where the conversation is: never under the pill or the lines beside it)
  views.lend = () => drawLend(lendBox, remote.lending, { lend: (p, task) => remote.lend(p, task), call: (c) => remote.browser(c) }, { connected: online() });
}
/** The agent's name, as the person gave it: the background says it on the agent's tabs, and on the card. */
const named = () => session instanceof RemoteSession && void session.browser("agentName", S.name).catch(() => {});
let frame = 0;
const stream = new Preview();

/** A device let in or out, as the list says it: its name is remembered, and it is a line in the conversation. */
async function device(e: Entry, notes: DeviceNote[]): Promise<void> {
  const b = e.body, by = e.by.kind === "you" ? e.by.device : undefined;
  if (b.type === "device.add") {
    const id = await idOf(b.key);
    S.devices.set(id, { name: b.name, at: e.at });
    notes.push({ seq: e.seq, at: e.at, what: "joined", id, name: b.name, by });
  } else if (b.type === "device.remove") notes.push({ seq: e.seq, at: e.at, what: "left", id: b.id, name: S.devices.get(b.id)?.name ?? translate("A device"), by });
}

/** A new entry of the device list, on an open connection (the session kept it first). */
async function listed(c: Shown, e: Entry): Promise<void> {
  if (c === shown && e.body.type === "history.reset") {
    void forgetPins(c.boxId, pinEpoch);
    library.close();
    pins = undefined;
    pinEpoch = e.hash;
  }
  const notes: DeviceNote[] = [];
  await device(e, notes);
  if (c !== shown) return;
  for (const n of notes) (n.what === "left" && lefts.push(n), chat.update(conv.note(n)));
  chat.tick(notes.length > 0); // a decision, a window, a device that left: what cards and lines show may have changed
  palette.refresh();
  library.refresh();
  status();
  await marks(c);
}

/** Every device's fingerprint: what it shows on its own screen, said in the list so that the two can be told apart. */
async function marks(c: Shown): Promise<void> {
  for (const d of c.roster.devices.values()) if (!prints.has(d.id)) prints.set(d.id, await fingerprint(d.key));
  island.drawDevices();
}

// ---- the views ----
let modelReview: HTMLDialogElement | undefined;
async function reviewModel(p: Press, q: ModelPress, revision?: number): ReturnType<SessionLike["model"]> {
  spend(p);
  const client = live(), model = island.modelNow(), shown = revision ?? model?.set?.n ?? 0;
  const ask = "ask" in q ? client.chat.asks.get(q.ask) : undefined;
  const trial: Destination = { provider: model && "trial" in model ? model.trial.by : translate("Trial provider"), model: translate("Trial model") };
  const destination = (url: string, as?: string, name?: string, account?: string): Destination =>
    ({ provider: hostOf(url), url, as, model: name || translate("Server default"), account });
  const current = model && "own" in model ? destination(model.own, model.as, model.name, model.secret)
    : model && "trial" in model ? trial : undefined;
  if ("ask" in q && (!ask?.model || ask.end)) throw new Local(translate("This request closed."));
  if ("url" in q && q.key && sensitive(q.key)) throw new Local(sensitive(q.key));
  const next = "url" in q ? destination(q.url, q.as, q.name, q.secret ?? (q.key ? translate("New API key") : q.kept ? translate("Saved API key") : undefined))
    : ask?.model && ask.model.to !== "trial" ? destination(ask.model.to, ask.model.as, ask.model.name, ask.model.secret) : trial;
  return await new Promise((resolve, reject) => {
    modelReview?.close();
    modelReview = reviewDestination({
      current, next, fresh: client.freshContext === true,
      still: () => session.client === client && (island.modelNow()?.set?.n ?? 0) === shown &&
        (!ask || (!ask.end && client.chat.asks.get(ask.hash) === ask)),
      cancel: () => reject(new Local(translate("Model unchanged."))),
      stale: () => {
        void island.refreshModel();
        reject(new Local(translate("The destination changed. Review it again.")));
      },
      commit: (press, fresh) => resolve(session.model(press, q, shown, fresh).finally(() => {
        if (session.client === client) void island.refreshModel();
      })),
    });
  });
}

const chat = new ChatView(() => conv, at, {
  openFile: (path) => void island.openPath(path),
  decide: (p, hash, run, minutes) => session.decide(p, hash, run, minutes),
  revoke: (p, request) => session.revoke(p, request),
  stop: (request) => live().stop(request),
  stopHelper: (agent) => {
    const client = session.client;
    if (!client || agent === "lead" || !working(S.agents, agent)) return;
    void client.stop(agent).then(() => {
      if (client === session.client) note(translate("Stop acknowledged."));
    }).catch((e) => {
      if (client !== session.client) return;
      note(e instanceof Said
        ? translate("Stop refused. {reason}", { reason: e.message })
        : translate("Io couldn’t confirm the stop. Check the task before trying again."));
    });
  },
  answer: (question, picked) => live().answer(question, picked),
  giveSecret: (p, request, value) => session.giveSecret(p, request, value),
  // (the press on the agent's card: what the door says of it, where it does not take it, is said on the card)
  useModel: async (p, ask) => {
    const r = await reviewModel(p, { ask });
    if (r.refused !== undefined) throw new Local(r.refused.replace(/\s+/g, " ").trim().slice(0, 400));
    const here = visit;
    for (const ms of [4_000, 20_000, 65_000]) setTimeout(() => {
      if (here === visit) void island.refreshModel();
    }, ms);
  },
  preferences: () => island.openPreferences(),
  device: (id) => island.showDevice(id),
  model: () => openModel(),
  retryTurn: (text) => send(text),
  explain,
});
const island = new Island({
  files: (op, path, text, rev, as, offset, len) => session.client?.files(op, path, text, rev, as, offset, len) ?? Promise.reject(new Local(translate("Io is offline. Try again once it reconnects."))),
  draft: (task) => {
    const prompt = task === "agent" ? translate("Bring in another agent to ") : translate("Start a new project for ");
    const prefix = task === "agent" ? translate("Bring in another agent to help with this.") : translate("Start a new project for this.");
    if (!input.value.trim()) input.value = prompt;
    else if (input.value.startsWith("/") || sensitive(input.value, true)) {
      note(translate("Finish or clear this draft first."));
      input.focus();
      return;
    } else if (!input.value.startsWith(prompt)) input.value = prefix + "\n\n" + input.value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  },
  rename: (name) => {
    S.name = name.replace(/\s+/g, " ").trim().slice(0, 24) || "Cora";
    store.pref.set("name", S.name);
    names();
    named();
  },
  retry: () => session.wake(false),
  connected: online,
  gone: () => !online() && !!away && Date.now() - away > 30_000,
  recent: () => conv.recent(),
  activity: () => timedSteps(recentSteps(conv.turns), shown?.entries.chat ?? []),
  context: (name) => contextWindow(studioState, S.agents.find((agent) => agent.name === name)),
  discuss: (path) => {
    // Treat paths as data, even if the name contains a newline or command.
    input.value += `${input.value ? " " : translate("About") + " "}${JSON.stringify(path)}${input.value ? " " : ", "}`;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
  },
  watch: (on) => void session.client?.watchScreen(on),
  input: (i) => {
    const client = live();
    if (i.type === "take") return session instanceof RemoteSession ? session.takeControl() : desktopTakes.take(client);
    if (i.type === "release") desktopTakes.cancel();
    return client.screenInput(i);
  },
  stopLead,
  boxId: () => shown?.boxId ?? "",
  how: () => {
    const how = session.rec?.how;
    return !how ? "" : "name" in how ? addressOf(how.name) : translate("Connected on {date}", {date:day(how.link)});
  },
  devices: () => !shown ? [] : [...shown.roster.devices.values()].map((d) => {
    // (one that was kept by a device that left is on its own: nobody that is in ever signed for it)
    const by = d.by === undefined ? translate("Kept access when {device} signed out", {device:S.devices.get(d.kept ?? "")?.name ?? translate("a device")}) : d.by === shown!.boxId ? translate("Connected on the computer running Io") : translate("Connected by {device}", {device:shown!.roster.devices.get(d.by)?.name ?? translate("a device")});
    const since = S.devices.get(d.id)?.at;
    const canUnlock = (d as { canUnlock?: boolean }).canUnlock ?? shown!.unlockingDevices?.includes(d.id);
    return { id: d.id, name: d.name, canUnlock, me: d.id === S.me, fp: prints.get(d.id) ?? "", from: since ? translate("{source} on {date}", {source:by,date:day(since)}) : by };
  }),
  list: () => shown?.roster.after ?? "",
  leaving: (id) => shown?.removal(id).leaving,
  removal: (id) => shown && removal(shown.roster, S.me, id, shown.removal(id)),
  unconfirmed: () => lefts.filter((n) => n.seq > session.confirmed).map((n) => n.name),
  workspaceAddress: () => {
    const how = session.rec?.how;
    return how && "name" in how ? addressOf(how.name) : undefined;
  },
  promised: () => session.promised,
  numbers: () => {
    const how = session.rec?.how;
    return how && "name" in how ? how.check : undefined;
  },
  checkNumbers: (text) => session.checkNumbers(text),
  remove: (p, id) => session.remove(p, id),
  forget: (p) => session.forget(p),
  revoke: (p, request) => session.revoke(p, request),
  secrets: () => session.secrets(),
  forgetSecret: async (p, name) => {
    const here = visit;
    const next = await session.forgetSecret(p, name);
    if (here === visit && studioState) void readStudio().catch(() => {});
    return next;
  },
  model: reviewModel,
  lookModel: (q) => session.lookModel(q),
  studio: graphSummary,
  providersUsing: (name) => studioState?.providers.filter((p) => p.key === "kept" && p.secret === name).map((p) => p.label) ?? [],
  openStudio,
  onModel: (m) => {
    if (studioState) return;
    $("model-name").textContent = m && "own" in m ? m.name || translate("Your model") : m && "trial" in m ? translate("Trial model") : translate("Model");
    $("choose-model").title = `Switch model (${$("model-name").textContent})`;
    status();
  },
  explain,
  status,
});

/** Everything on screen that carries the lead's name. */
function names(): void {
  $("chat").setAttribute("aria-label", translate("Your conversation with {name}", {name:S.name}));
  island.box.setAttribute("aria-label", S.name);
  $("input").setAttribute("aria-label", translate("Message {name}", {name:S.name}));
  syncSend();
  status();
  chat.renderAll();
  island.redraw();
}

/**
 * The pill's line: the connection when there is none, then what needs you, then what Cora is doing. And beside the
 * pill: what runs without asking right now, and the door's silence when it lasts.
 */
function status(): void {
  checkTask?.();
  drawCheck();
  const now = at(), st = session.stage, link = st.at === "member" ? st.link : undefined, on = online();
  const open = now ? windows(now.logs, now.now, now.confirmed) : [];
  const needs = now && on ? conv.pending(now.logs, now.now, open).length + asking(now.logs.chat).length : 0;
  if (!on && $("reply-status").hasChildNodes()) $("reply-status").replaceChildren();
  if (!needs && $("decision-status").hasChildNodes()) $("decision-status").replaceChildren();
  // (a connection that went is said quietly at first: a blip, a laptop waking, shows nothing; after a few seconds the
  // pill says it reconnects; one that lasts is said once, in the line beside the pill, with the way to try now)
  const long = !!away && Date.now() - away >= BLIP, lasts = !!away && Date.now() - away >= LASTS;
  // (where the connection stands, on the page itself: what its look keys on, and what a check reads)
  $("app").dataset.link = st.at === "member" ? (on ? "open" : link === "open" ? "connecting" : link) : "";
  // (a page that has shown nothing yet says at once that it connects: there is nothing else on it to look at)
  const text = !link ? "" : (link === "connecting" || link === "away") ? (!shown ? translate("Connecting…") : long ? translate("Reconnecting…") : "") : link === "resting" ? translate("Io is open in another tab")
    : link === "garbled" ? translate("Reconnecting…")
    : needs ? translate("Needs you") : leadComing() ? translate("Getting ready…") : working(S.agents) ? busy(now?.now) : leadGone() ? translate("Starting again…") : "";
  $("app").toggleAttribute("data-working", on && working(S.agents));
  if (on && receipt && !document.hidden) catchUp();
  if (!arrival.hidden && (needs || !on)) clearArrival();
  island.pill(text, needs, on);
  document.title = st.at === "member" && needs ? translate("{name} needs you ({app})", {name:S.name, app:CLIENT_NAME}) : CLIENT_NAME;
  const quiet = session.quiet();
  const door = !on ? "" : session.client?.standing === "behind" && quiet > 20_000 ? translate("Syncing the latest changes…")
    : quiet > 60_000 ? translate("No response from the computer running Io for {n} min", {n:Math.round(quiet / 60_000)}) : "";
  // (a connection that is down is dialed again by itself, at pauses that grow: the person can ask for a dial now)
  // (and what the person can do: start Io at its computer, or, after bringing the name to a new one, open a link from
  // there, which asks before it moves this browser)
  const down = link === "away" && lasts ? translate("Can’t connect to Io. Check that the computer running Io is online.") : link === "garbled" && lasts ? translate("Io couldn’t read the latest changes. Reconnecting…") : "";
  island.lines(open, (t) => hhmm(Date.now() + t - (now?.now ?? Date.now())), door, on, down);
  island.atWork(on ? atWork(now?.now) : []);
  hello(link, on);
}

/**
 * The pill while Cora works: for how long ("Working for 4 min"); who works with her is in the agents panel, and what she
 * does step by step inside her reply.
 */
function busy(now = Date.now()): string {
  const t = conv.answering(), long = t ? span(now - t.first.at) : "";
  return long ? translate("Working for {duration}", {duration:long}) : translate("Working");
}

/** A while, as a person says it: nothing under a minute, then minutes, then hours and minutes. */
function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? "" : s < 3600 ? translate("{n} min",{n:Math.floor(s/60)}) : translate("{h} h {m} min",{h:Math.floor(s/3600),m:Math.floor(s%3600/60)});
}

/** Who is at work now, by name, and on what (the last step each took in the turn under way): for the agents panel. */
function atWork(now = Date.now()): { agent: string; name: string; doing: string; since?: string }[] {
  const t = conv.answering();
  return S.agents.filter((a) => a.state === "working" && !a.coming).map((a) => {
    const theirs = t?.steps.filter((s) => s.agent === a.name) ?? [], step = theirs.findLast((s) => s.state === "running") ?? theirs.at(-1);
    const lead = a.name === "lead", since = lead && t ? span(now - t.first.at) : "";
    return { agent: a.name, name: lead ? S.name : a.name.split("/").pop() || a.name, doing: step?.text ?? (lead ? translate("Thinking it through") : translate("Working")), ...(since ? { since: translate("for {duration}", {duration:since}) } : {}) };
  }).sort((x, y) => Number(y.name === S.name) - Number(x.name === S.name));
}

// Starters are editable drafts. A draft or attachment of the person's own takes precedence.
let helloDrawn = "";
const STARTERS = [
  [ICON.project, translate("Start a project"), translate("Start a new project for ")],
  [ICON.research, translate("Research a topic"), translate("Research both sides and give me a short brief with sources on ")],
  [ICON.watch, translate("Track a webpage"), translate("Watch this web page and tell me when it changes: ")],
];
function hello(link: string | undefined, on: boolean): void {
  const h = $("hello"), chat = $("chat"), starters = $("starters");
  const said = conv.turns.some((t) => t.you || t.steps.length || t.items.some((i) => i.kind !== "device" || i.note.id !== S.me || i.note.what !== "joined")) || outbox.length > 0;
  const show = session.stage.at === "member" && !said && link !== "resting";
  const state = !show ? "" : !on ? "connecting" : leadComing() ? "coming" : "here";
  if (`${state}:${S.name}` === helloDrawn) return;
  helloDrawn = `${state}:${S.name}`;
  h.hidden = !state;
  chat.classList.toggle("welcome", !!state && on);
  $("find-toggle").hidden = false;
  starters.hidden = !state || !on;
  // Keep the optional invitation after the welcome actions. In conversation
  // the dock reserves space for it above the composer.
  if (!starters.hidden && numbersBox.parentElement !== chat) starters.after(numbersBox);
  if (starters.hidden && numbersBox.parentElement === chat) $("composer").before(numbersBox);
  if (!state) return html(h, "");
  if (!on) return html(h, `<div class="hello-card" data-state="connecting"><p>${translate("Connecting to Io…")}</p></div>`);
  html(h, `<div class="hello-card" data-state="${state}"><h2>${translate("What shall we work on?")}</h2><p>${esc(translate("I’m {name}, your agent. I have my own virtual computer and browser inside Io.",{name:S.name}))}</p></div>`);
  html(starters, STARTERS.map(([icon, label, text]) => `<button type="button" data-try="${esc(text)}">${icon}${label}</button>`).join(""));
  for (const b of starters.querySelectorAll<HTMLElement>("[data-try]")) {
    b.addEventListener("click", () => {
      if (input.value || attached.length) return;
      input.value = b.dataset.try ?? "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
  }
}

/**
 * Where a new endpoint is connected (the picker or a failed model card): Settings with
 * the model's switcher open, the keyboard in its first field. Nothing is signed by opening it: Use is the press.
 */
function openModel(): void {
  if (island.hasStudio) return void openStudio();
  island.switchModel();
  setTimeout(() => {
    const at = $("settings");
    (at.querySelector<HTMLElement>("#s-model input") ?? at.querySelector<HTMLElement>("#s-model button"))?.focus({ preventScroll: true });
  }, 60);
}

// ---- the composer: say, and attach; while Cora works, its button stops her ----
const input = $<HTMLTextAreaElement>("input"), sendBtn = $<HTMLButtonElement>("send"), chips = $("chips"), fileIn = $<HTMLInputElement>("file");
type File_ = { id: string; name: string; size: number; bytes: Uint8Array; thumb?: string; mime: string };
const attachmentPreview = createAttachmentPreview();
let reading = 0;
let attached: File_[] = []; // files picked, dropped or pasted, not yet anywhere but here

/** Something that did not go through, said where it was asked: above the composer, until the next try. */
let noteKind: "reading" | "draft" | undefined;
function note(text: string, kind?: typeof noteKind): void {
  noteKind = kind;
  const n = $("c-note");
  n.textContent = text;
  n.hidden = !text;
}

const leadGone = () => S.agents.some((a) => a.name === "lead" && a.state === "gone");
// (it is being set up, started or connected, SPEC §13: what is written waits for it, and there is nothing of it to stop)
const leadComing = () => S.agents.some((a) => a.name === "lead" && a.coming === true);

const stopButton = $<HTMLButtonElement>("stop-task");
html(stopButton, ICON.stop);
html(sendBtn, ICON.up);
stopButton.onclick = stopLead;
let stopping: HTMLDialogElement | undefined;
let checkTask: (() => void) | undefined;
function syncSend(): void {
  const on = online(), has = !!input.value.trim() || attached.length > 0;
  $("chat").classList.toggle("draft", !!input.value || attached.length > 0);
  stopButton.hidden = !on || !working(S.agents) || leadComing();
  checkTask?.();
  sendBtn.disabled = !!reading || !on || !has;
  const st = session.stage;
  // (one place says where Cora is, the pill: the composer invites, and what is written waits for her. Only before
  // anything of the workspace was ever on this page does it say that it connects)
  input.placeholder = on || shown || (st.at === "member" && st.link !== "connecting") ? translate("Message {name}", {name:S.name}) : translate("Connecting…");
  // (offline, the words can still be written; they are sent once the connection is back, by a press as always)
  sendBtn.title = !on && st.at === "member" && st.link !== "connecting" ? translate("You can send this when Io reconnects") : "";
}


/**
 * What is said leaves the composer at once and shows at the end of the conversation, on its way, until the records
 * have it; the composer is free for the next thing meanwhile. Messages go one after the other, in their order, each
 * with a mark of this browser's own, so that one sent again after a lost connection is said once. One that does not
 * go through comes back to the composer with whatever was to follow it, and why is said there; sent again as it
 * was, it carries the same mark (and the files it had taken along are not taken again).
 */
interface Out {
  ref: string;
  text: string;
  files: File_[];
  said?: string; // the words as they are sent, with where each file went (once the files are there)
  slow?: boolean; // it is taking a while
  sent?: boolean; // the box has it (its entry may still be on its way)
}
const outbox: Out[] = [];
const retry = new Map<string, { ref: string; said?: string }>(); // what came back, by its words and files
let draining = false, visit = 0;

// Reconnecting to the same workspace keeps the draft. Leaving it discards all
// pending local work, including any file reads that finish after the switch.
function leaveWorkspace(): void {
  attachmentPreview.close();
  clearDrop();
  library.close();
  pins = undefined;
  palette.close();
  shortcuts.close();
  clearArrival();
  visit++;
  modelReview?.close();
  stopping?.close();
  studioState = undefined;
  studioUnsupported = false;
  studio?.reset();
  $("team-graph").hidden = true;
  $("team-graph").querySelector("span")!.textContent = "";
  shown = undefined;
  conv = new Conversation();
  boxSeq = -1;
  lefts = [];
  prints.clear();
  S.devices.clear();
  outbox.length = 0;
  retry.clear();
  menu.close();
  modelPicker.reset();
  island.reset();
  $("model-name").textContent = translate("Model");
  $("choose-model").title = translate("Switch model");
  input.value = fileIn.value = "";
  attached = [];
  drawChips();
  note("");
  grow();
  chat.pending([]);
  chat.renderAll();
}

const mark = () => crypto.randomUUID().replaceAll("-", "");
// A rejected message may be retried with its previous upload paths only while the same chips remain.
// Picking a replacement creates a new ID, even for a file with the same name and size.
const keyOf = (text: string, files: File_[]) => JSON.stringify([text, ...files.map((f) => f.id)]);

function send(text: string, files: File_[] = []): void {
  const why = sensitive(text, true) || files.map((f) => sensitive(f.name)).find(Boolean);
  if (why) return note(why);
  const key = keyOf(text, files), again = retry.get(key);
  retry.delete(key);
  outbox.push({ ref: again?.ref ?? mark(), text, files, said: again?.said });
  note("");
  chat.pending(outbox.map(shownOut));
  status();
  chat.toEnd();
  void drain();
}
const shownOut = (m: Out) => ({ text: m.said ?? [m.text, ...m.files.map((f) => translate("Attached: {file}",{file:f.name}))].filter(Boolean).join("\n\n"), slow: m.slow });

async function drain(): Promise<void> {
  if (draining) return;
  draining = true;
  for (let m = outbox.find((x) => !x.sent); m; m = outbox.find((x) => !x.sent)) {
    const here = visit, out = m, slow = setTimeout(() => (out.slow = true, chat.pending(outbox.map(shownOut))), 900);
    let step = "say";
    try {
      if (m.said === undefined) {
        step = "attach";
        const paths: string[] = [];
        for (const f of m.files) {
          paths.push(await uploadFile("/work/uploads", f, {
            files: (...args) => live().files(...args),
            active: () => visit === here,
            progress: (_, sent, total) => {
              if (sent) note(translate("Uploading {file}… {done} / {total}", { file: f.name, done: formatSize(sent), total: formatSize(total) }));
            },
          }));
          note("");
        }
        if (visit !== here) continue;
        m.said = `${m.text}${m.text && paths.length ? "\n\n" : ""}${paths.map((p) => `Attached: \`${p}\``).join("\n")}`;
        step = "say";
      }
      const blocked = sensitive(m.said, true);
      if (blocked) throw new Local(blocked);
      await live().say(m.said, undefined, undefined, m.ref);
      m.sent = true;
    } catch (e) {
      if (visit !== here || !outbox.includes(m)) continue;
      // not said: this and what was to follow it go back to the composer, in their order, before what is typed there now
      const back = outbox.splice(outbox.indexOf(m));
      for (const b of back) retry.set(keyOf(b.text, b.files), { ref: b.ref, said: b.said });
      input.value = [...back.map((b) => b.text), input.value.trim()].filter(Boolean).join("\n\n");
      attached = [...back.flatMap((b) => b.files), ...attached];
      drawChips();
      grow();
      note(`${step === "attach" ? translate("Couldn't attach it.") : translate("Not sent.")} ${explain(e)}`);
    } finally {
      clearTimeout(slow);
    }
    chat.pending(outbox.map(shownOut));
    status();
  }
  draining = false;
}

const CHIP_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);
const grow = () => {
  input.style.height = "auto";
  input.style.height = `${Math.min(132, input.scrollHeight)}px`;
  syncSend();
};
const finishDraft = translate("Finish or clear your draft before using this command.");
input.addEventListener("input", () => {
  if (!arrival.hidden) clearArrival();
  if (noteKind === "draft") note("");
  grow();
});
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !composing(e)) (e.preventDefault(), $<HTMLFormElement>("composer").requestSubmit());
});
$("composer").addEventListener("submit", (e) => {
  e.preventDefault();
  if (reading) return;
  const text = input.value.trim(), files = attached;
  if (!text && !files.length) return;
  if (!arrival.hidden) clearArrival();
  const why = sensitive(text, true);
  if (why) return note(why);
  const c = parse(text), sub = said(text);
  if (!online() && (!c || c.cmd.sent)) {
    note(translate("Your draft is here. Send it when Io reconnects."));
    return;
  }
  // Local commands must never send a waiting attachment. Sent control commands
  // (/clear, /compact, bare /goal, /goal pause|resume|clear|status, /plan, /plan off)
  // must not upload or attach waiting files either.
  if (c && (!c.cmd.sent || (!c.rest && c.cmd.name !== "plan"))) return command(c.cmd, c.rest);
  if (sub && files.length && !acceptsAttachments(sub.name, sub.rest)) return note(finishDraft, "draft");
  menu.close();
  modelPicker.close();
  input.value = "";
  attached = [];
  drawChips();
  grow();
  send(text, files);
  input.focus();
});

/** Only this workspace and the task visible when the dialog opened can be stopped. */
function stopLead(): void {
  const client = session.client, turn = conv.answering(), workspace = conv, agent = S.name;
  if (stopping || !online() || !client || !working(S.agents) || leadComing()) return;
  const still = () => online() && client === session.client && workspace === conv && agent === S.name && conv.answering() === turn && working(S.agents) && !leadComing();
  const dialog = stopping = document.createElement("dialog");
  dialog.className = "task-confirm";
  dialog.setAttribute("aria-labelledby", "stop-title");
  html(dialog, `<h2 id="stop-title">${esc(translate("Stop {name}’s task?", {name:S.name}))}</h2>
    <p>${esc(translate("This ends {name}’s running workspace programs and delegated tasks. Queued messages may be lost.", {name:S.name}))}</p>
    <footer><button type="button" class="cbtn" autofocus>${translate("Keep working")}</button>
    <button type="button" class="cbtn danger">${translate("Stop task")}</button></footer>`);
  const [cancel, confirm] = dialog.querySelectorAll("button");
  let pending = false;
  checkTask = () => { if (!pending && !still()) dialog.close(); };
  cancel.onclick = () => dialog.close();
  dialog.oncancel = (e) => { if (pending) e.preventDefault(); };
  dialog.onclose = () => {
    dialog.remove();
    stopping = checkTask = undefined;
  };
  confirm.onclick = async () => {
    if (pending || !still()) return dialog.close();
    pending = cancel.disabled = confirm.disabled = true;
    confirm.textContent = translate("Stopping…");
    let timer: number | undefined;
    try {
      await Promise.race([client.stop("lead"), new Promise<never>((_, reject) => {
        timer = setTimeout(reject, 15_000);
      })]);
      if (conv === workspace) note(translate("Stop acknowledged."));
    } catch (e) {
      if (conv === workspace) {
        note(e instanceof Said
          ? translate("Stop refused. {reason}", { reason: e.message })
          : translate("Io couldn’t confirm the stop. Check the task before trying again."));
      }
    } finally {
      clearTimeout(timer);
      dialog.close();
    }
  };
  document.body.append(dialog);
  dialog.showModal();
}

/**
 * A command picked in the menu, or typed whole. /clear and /compact are said to Cora at once, as the person's message;
 * /goal waits in the composer for what the goal is; /model opens the inline model picker; /stop and /help act here.
 */
function command(c: Command, rest = "", toolbar = false): void {
  // A click in the command list must not silently replace an unrelated draft.
  if (reading) return;
  const draft = toolbar && input.value;
  if (noteKind === "draft") note("");
  menu.close();
  if (c.name === "settings") {
    if (!draft && !rest) (input.value = "", grow());
    return island.openPreferences();
  }
  if (c.sent && !online()) return note(translate("Use this command when Io reconnects."));
  if (draft || (attached.length && c.sent && !c.takes)) {
    if (c.name === "model") return void modelPicker.open("", true);
    if (c.name === "help") return menu.showAll();
    if (c.name === "goal" || c.name === "plan") {
      input.value = `/${c.name} ${input.value}`;
      input.focus();
      return grow();
    }
    if (c.name === "stop" && online() && working(S.agents)) return stopLead();
    return note(finishDraft, "draft");
  }
  const clear = () => (input.value = "", grow());
  note("");
  if (c.name === "goal" || c.name === "plan") {
    input.value = `/${c.name} `;
    grow();
    input.focus();
    return input.setSelectionRange(input.value.length, input.value.length);
  }
  if (c.sent) return void (clear(), send(`/${c.name}`), input.focus());
  if (c.name === "model") {
    if (rest && modelPicker.focusMatch(rest)) return;
    if (!rest) (input.value = "", grow());
    void modelPicker.open(rest);
    return;
  }
  if (c.name === "help") return void (clear(), input.focus(), menu.showAll());
  // (/stop: what the Stop button does, when there is something to stop)
  clear();
  if (online() && working(S.agents) && !leadComing()) return stopLead();
  else {
    const idle = translate("{name} isn’t working on anything.", {name:S.name});
    note(idle);
    setTimeout(() => $("c-note").textContent === idle && note(""), 2500);
  }
  input.focus();
}
const menu = new CommandMenu(input, $("composer"), (c, toolbar) => command(c, "", toolbar));
const modelPicker = new ModelPicker(input, $("composer"), {
  connected: online,
  current: () => island.modelNow(),
  ...(bridge ? {
    studio: readStudio,
    currentGraph: () => studioState,
    freshContext: bridge.freshContext,
    activateGraph: bridge.activateGraph.bind(bridge),
    saveGraph: bridge.saveGraph.bind(bridge),
    switchedGraph: studioChanged,
  } : {}),
  secrets: () => session.secrets(),
  lookModel: (q) => session.lookModel(q),
  model: reviewModel,
  openPreferences: () => openModel(),
  explain,
  note,
  onSwitched: () => {
    void island.refreshModel();
    for (const ms of [4_000, 20_000, 65_000]) setTimeout(() => void island.refreshModel(), ms);
  },
});

// The same menus work above the docked composer and the welcome field. A short
// viewport gets a scrollable list, with the selected row always visible.
function fitMenus(): void {
  const form = $("composer"), room = form.getBoundingClientRect().top - $("ihead").getBoundingClientRect().bottom;
  form.style.setProperty("--menu-space", `${Math.max(56, room - 18)}px`);
}
// Reserve the actual size of the floating controls, including a rewrapped draft, chips or a status notice.
const chatRoot = $("chat"), dock = $("dock"), finder = $("finder"), bar = $("bar");
function measureChat(): void {
  const bounds = chatRoot.getBoundingClientRect();
  if (!bounds.height) return;
  const bottom = (node: HTMLElement) => node.hidden ? 0 : node.getBoundingClientRect().bottom - bounds.top;
  const header = island.state === "rest" ? bottom(island.box) : 0;
  const controls = Math.max(header, bottom(finder));
  bar.style.setProperty("--above", Math.ceil(controls + 8) + "px");
  const top = Math.ceil(Math.max(controls, bottom(bar), 50) + 8);
  const reserve = chatRoot.classList.contains("welcome") ? dock.offsetHeight : Math.ceil(bounds.bottom - dock.getBoundingClientRect().top + 20);
  chatRoot.style.setProperty("--clear", top + "px");
  chatRoot.style.setProperty("--dock-height", reserve + "px");
  chat.sizeRoom();
  chat.follow();
}
let measureFrame = 0;
function scheduleMeasure(): void {
  measureFrame ||= requestAnimationFrame(() => {
    measureFrame = 0;
    measureChat();
  });
}
const geometry = new ResizeObserver(scheduleMeasure);
for (const node of [chatRoot, dock, finder, bar, island.box]) geometry.observe(node);
let dockWidth = 0;
new ResizeObserver(([entry]) => {
  // A rotation or a sidebar opening can rewrap the draft without an input event.
  if (dockWidth !== entry.contentRect.width) {
    dockWidth = entry.contentRect.width;
    requestAnimationFrame(grow);
  }
  // When the keyboard leaves room for one line, keep an end caret on that line.
  if (input.selectionStart === input.value.length) input.scrollTop = input.scrollHeight;
  fitMenus();
}).observe($("dock"));
new MutationObserver(() => { fitMenus(); scheduleMeasure(); }).observe($("chat"), { attributes: true, attributeFilter: ["class"] });
// Some phone keyboards resize only the visible portion of the page. Keep
// pinch zoom native and move the whole app together while a keyboard is up.
function fitViewport(): void {
  const view = visualViewport, app = $("app");
  const covered = view && view.scale === 1 && view.height + 80 < innerHeight;
  app.style.setProperty("--view-height", covered ? `${view.height}px` : "");
  app.style.setProperty("--view-top", covered ? `${view.offsetTop}px` : "");
  app.classList.toggle("short", !!covered && view.height < 575);
  $("composer").classList.toggle("compact", (covered ? view.height : innerHeight) <= 410);
  island.layout();
  fitMenus();
  // A change in the visual viewport can shrink just the textarea without resizing the dock.
  if (input.selectionStart === input.value.length) input.scrollTop = input.scrollHeight;
}
visualViewport?.addEventListener("resize", fitViewport);
visualViewport?.addEventListener("scroll", fitViewport);
addEventListener("resize", fitViewport);
fitViewport();
const transcript = initFind(() => island.showChat());
const decisions = () => pendingDecisions(conv, online() ? at() : undefined, S.name);
const canNavigate = () => !!shown && session.stage.at === "member" && $("gate").hidden && !island.control;

function paletteResults(query: string) {
  const group = translate("Views"), appearance = translate("Appearance");
  const commands: PaletteItem[] = [
    { id: "chat", group, label: translate("Chat") },
    { id: "preview", group, label: translate("Preview") },
    { id: "activity", group, label: translate("Activity") },
    { id: "files", group, label: translate("Files") },
  ];
  if (bridge && !studioUnsupported && bridge.hasStudio !== false && online()) {
    commands.push({ id: "studio", group, label: translate("Model Studio") });
  }
  commands.push(
    { id: "island", group, label: translate("Island") },
    { id: "library", group, label: translate("Session library"), shortcut: navigator.platform.startsWith("Mac") ? "⇧ ⌘ F" : "Ctrl Shift F" },
    { id: "shortcuts", group, label: translate("Keyboard shortcuts"), shortcut: "?" },
    ...(query.trim() ? [{ id: "find", group, label: translate("Find in conversation"), shortcut: navigator.platform.startsWith("Mac") ? "⇧ ⌘ K" : "Ctrl Shift K" }] : []),
    { id: "dark", group: appearance, label: translate("Dark Navy") },
    { id: "light", group: appearance, label: translate("Light") },
    { id: "system", group: appearance, label: translate("System") },
  );
  return searchPalette(query, commands, conv.turns, island.folders, decisions(), S.name);
}

function navigate({ id }: Pick<PaletteItem, "id">): void {
  if (!canNavigate()) return;
  if (id === "light" || id === "dark" || id === "system") return chooseMode(id);
  if (id === "studio") return void openStudio();
  if (id === "library") return openLibrary();
  if (id === "shortcuts") return shortcuts.open();
  if (id === "find") return transcript.open();
  if (id === "chat") {
    if (island.state !== "rest") island.setState("rest", island.state === "file" ? "file" : undefined);
    return input.focus();
  }
  if (id === "island") {
    if (island.state === "rest") island.open();
    return $("ihead").focus();
  }
  if (id.startsWith("decision:")) {
    // A command only focuses an outstanding card. The card still owns every signed action.
    if (decisions().some((item) => item.id === id)) island.review(id.slice(9));
    return;
  }
  if (id.startsWith("turn:")) {
    island.showChat();
    return chat.reveal(Number(id.slice(5)));
  }
  if (id.startsWith("file:")) void island.openPath(id.slice(5));
  else island.showBench(id);
  $("workbench").querySelector<HTMLElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
}

// A history reset may reuse turn sequence numbers.
let pinEpoch: string | undefined, pins: ReturnType<typeof libraryPins> | undefined;
const library = createLibrary(
  () => libraryIndex(conv.turns, island.folders, decisions(), S.name, island.previews),
  (id) => navigate({ id }),
);
// showModal restores the previous focus on dismissal. When a shortcut hides
// its own origin, hand focus to that layer's persistent control first.
function prepareDialog() {
  const origin = document.activeElement;
  const back = $("finder").contains(origin) ? $("find-toggle")
    : modelPicker.el.contains(origin) ? $("choose-model")
    : menu.el.contains(origin) ? input
    : $("agent-panel").contains(origin) ? $("idots")
    : $("scene-menu").contains(origin) ? $("scene-button")
    : undefined;
  transcript.close();
  modelPicker.close();
  menu.close();
  back?.focus({ preventScroll: true });
}
function openLibrary(query = "") {
  if (!canNavigate() || !shown || document.querySelector("dialog[open]")) return;
  prepareDialog();
  library.open(pins ??= libraryPins(shown.boxId, shown.me.id, pinEpoch, () => library.refresh()), query);
}
document.addEventListener("keydown", (e) => {
  if (e.defaultPrevented || composing(e) || e.altKey || !e.shiftKey || !(e.metaKey || e.ctrlKey) ||
    (e.code !== "KeyF" && e.key.toLowerCase() !== "f") || !canNavigate()) return;
  if (!library.isOpen() && !palette.isOpen() && document.querySelector("dialog[open]")) return;
  e.preventDefault();
  if (e.repeat) return;
  if (library.isOpen()) return library.close();
  const query = palette.isOpen() ? $<HTMLInputElement>("palette-input").value : "";
  palette.close();
  openLibrary(query);
}, true);
const shortcuts = createShortcuts();
document.addEventListener("keydown", (e) => {
  if (!shortcutsKey(e) || !canNavigate() || document.querySelector("dialog[open]")) return;
  e.preventDefault();
  prepareDialog();
  shortcuts.open();
});
const palette = createPalette(paletteResults, navigate, openLibrary);
function openPalette() {
  if (!canNavigate() || document.querySelector("dialog[open]")) return;
  prepareDialog();
  palette.open();
}
$("find-toggle").addEventListener("click", openPalette);
document.addEventListener("keydown", (e) => {
  if (e.defaultPrevented || composing(e) || e.altKey || e.shiftKey || !(e.ctrlKey || e.metaKey) ||
    (e.key.toLowerCase() !== "k" && e.code !== "KeyK") || !canNavigate()) return;
  if (!palette.isOpen() && document.querySelector("dialog[open]")) return;
  e.preventDefault();
  if (!e.repeat) palette.isOpen() ? palette.close() : openPalette();
}, true);
$("command-toggle").addEventListener("click", () => {
  modelPicker.close();
  input.focus();
  if (menu.open) menu.close();
  else menu.showAll();
});
$("team-graph").addEventListener("click", () => {
  $("agent-panel").hidePopover();
  $("choose-model").click();
});
$("choose-model").addEventListener("click", () => {
  menu.close();
  if (modelPicker.openState) return modelPicker.close();
  void modelPicker.open("", true);
});

/** Any file picked, dropped or pasted (text, images, PDFs, archives, up to 100 MB): attached to the next message. */
async function attach(files: Iterable<File>): Promise<void> {
  const here = visit;
  reading++;
  syncSend();
  note(translate("Reading attachments…"), "reading");
  try {
    await readFiles(files, here);
  } catch {
    if (visit === here) note(translate("Couldn't read an attachment. Check the files before sending."));
  } finally {
    reading--;
    if (!reading && noteKind === "reading") note("");
    drawChips();
    syncSend();
    if (visit === here && !$("chat").inert && $("gate").hidden) input.focus({ preventScroll: true });
  }
}

async function readFiles(files: Iterable<File>, here: number): Promise<void> {
  for (const f of files) {
    const mime = f.type || "";
    const defaultExt = mime.startsWith("image/") ? `.${mime.slice(6).replace(/[^a-z0-9]/gi, "").replace("jpeg", "jpg") || "png"}` : ".txt";
    const name = f.name || (mime.startsWith("image/") ? `screenshot${defaultExt}` : "pasted.txt");
    if (sensitive(name)) {
      note(sensitive(name));
      continue;
    }
    if (f.size > UPLOAD_MAX_BYTES) {
      note(translate("{file} is over 100 MB.", {file:name}));
      continue;
    }
    // Keep the original bytes throughout, including a UTF-8 BOM.
    const why = await scanFile(f);
    if (visit !== here) return;
    if (why) {
      note(why);
      continue;
    }
    const buf = new Uint8Array(await f.arrayBuffer());
    if (visit !== here) return;
    const thumb = CHIP_IMAGE_TYPES.has(mime) && buf.length <= 4 << 20
      ? `data:${mime};base64,${bytesToBase64(buf)}`
      : undefined;
    attached.push({ id: mark(), name, size: buf.length, bytes: buf, thumb, mime });
  }
}
function attachmentIcon(f: File_): string {
  if (f.thumb) return `<img class="chip-img" alt="" src="${esc(f.thumb)}">`;
  const audio = isAudioAttachment(f);
  const table = /\.(csv|tsv|xlsx?|ods)$/i.test(f.name);
  const code = /\.(js|ts|json|css|html|py|rs|go|sh)$/i.test(f.name);
  const kind = audio ? "audio" : table ? "table" : code ? "code" : "file";
  const icon = audio ? ICON.watch : code ? ICON.code : table
    ? '<svg viewBox="0 0 20 20"><rect x="2" y="3" width="16" height="14" rx="2"/><path d="M2 8h16M2 12.5h16M8 8v9"/></svg>'
    : ICON.file;
  return `<span aria-hidden="true" class="chip-icon" data-kind="${kind}">${icon}</span>`;
}
function drawChips(): void {
  html(chips, attached.map((f, i) =>
    `<span class="chip"><button class="chip-open" type="button" data-i="${i}" aria-haspopup="dialog"
      aria-label="${esc(translate("Preview {file}", { file: f.name }))}" title="${esc(f.name)}">
      ${attachmentIcon(f)}<span class="chip-info"><bdi class="chip-n">${esc(f.name)}</bdi>
      <span class="chip-sz">${esc(formatSize(f.size))}</span></span>
    </button><button type="button" class="chip-x" data-i="${i}" aria-label="${esc(translate("Remove {file}", { file: f.name }))}">${ICON.x}</button></span>`
  ).join(""));
}
chips.addEventListener("click", (e) => {
  const button = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-i]");
  if (!button) return;
  const index = Number(button.dataset.i), file = attached[index];
  if (!file) return;
  if (button.classList.contains("chip-open")) return attachmentPreview.open(file);
  attached.splice(index, 1);
  drawChips();
  syncSend();
  const next = chips.querySelectorAll<HTMLButtonElement>(".chip-x");
  (next[Math.min(index, next.length - 1)] ?? input).focus();
});
$("attach").addEventListener("click", () => fileIn.click());
fileIn.multiple = true;
fileIn.addEventListener("change", () => {
  const files = [...fileIn.files ?? []];
  fileIn.value = "";
  void attach(files);
});
// A file dragged onto the page is attached (or uploaded straight into an open project folder if dropped on the Island).
const dragged = (e: DragEvent) => [...e.dataTransfer?.types ?? []].includes("Files");
$("composer").dataset.drop = translate("Drop files to attach");
let dragDepth = 0;
const setDrop = (on: boolean, onIsland = false) => {
  if (on && onIsland) island.box.dataset.drop = translate("Upload to {folder}",{folder:String(island.currentFolder())});
  $("composer").classList.toggle("dropping", on && !onIsland);
  island.box.classList.toggle("dropping", on && onIsland);
};
function clearDrop() {
  dragDepth = 0;
  setDrop(false);
}
const canDrop = () => online() && $("gate").hidden && !document.querySelector("dialog[open]");
addEventListener("blur", clearDrop);
addEventListener("dragend", clearDrop);
addEventListener("dragenter", (e) => {
  if (!dragged(e) || !canDrop()) return;
  dragDepth++;
  const onIsland = island.box.contains(e.target as Node) && !!island.currentFolder();
  setDrop(true, onIsland);
});
addEventListener("dragleave", (e) => {
  if (!dragged(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0 || !e.relatedTarget) clearDrop();
});
addEventListener("dragover", (e) => {
  if (!dragged(e)) return;
  e.preventDefault();
  const ok = canDrop();
  e.dataTransfer!.dropEffect = ok ? "copy" : "none";
  if (ok) {
    const onIsland = island.box.contains(e.target as Node) && !!island.currentFolder();
    setDrop(true, onIsland);
  }
});
addEventListener("drop", (e) => {
  if (!dragged(e)) return;
  e.preventDefault();
  clearDrop();
  if (!canDrop()) return;
  const files = [...e.dataTransfer!.files];
  if (!files.length) return;
  const folder = island.box.contains(e.target as Node) ? island.currentFolder() : undefined;
  if (island.box.contains(e.target as Node) && !folder) return note(translate("Open a folder before dropping files here."));
  if (folder) void island.uploadFilesTo(folder, files);
  else void attach(files);
});
function guardInsertion(e: Event, text: string): boolean {
  const why = sensitive(text, true) || sensitive(input.value.slice(0, input.selectionStart) + text + input.value.slice(input.selectionEnd), true);
  if (why) {
    e.preventDefault();
    note(why);
  }
  return !!why;
}
input.addEventListener("beforeinput", (e) => {
  if (e.data && !e.isComposing) guardInsertion(e, e.data);
});
input.addEventListener("drop", (e) => guardInsertion(e, e.dataTransfer?.getData("text/plain") ?? ""));
input.addEventListener("paste", (e) => {
  const text = e.clipboardData?.getData("text/plain") ?? "";
  if (guardInsertion(e, text)) return;
  const files = [...e.clipboardData?.files ?? []];
  if (!files.length && e.clipboardData?.items) {
    for (const item of e.clipboardData.items) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
  }
  if (files.length) {
    e.preventDefault();
    if (text) {
      input.setRangeText(text, input.selectionStart, input.selectionEnd, "end");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    void attach(files);
  }
});


/**
 * The name someone picked on the homepage: the one thing taken from the page's own address (in the extension, the
 * background put it there from the web address the browser reported). Since anyone can open the page at an address,
 * the name only fills the field. The address is cleared of it, and the extension's page of whatever else it held,
 * unread (the page the lab serves keeps its fragment, which is its pairing link: below).
 */
function wantedName(): string {
  const name = nameIn(location.search);
  if (location.search || (EXTENSION && location.hash)) history.replaceState(null, "", location.pathname + (EXTENSION ? "" : location.hash));
  return name;
}

// ---- start ----
S.name = store.pref.get("name") || "Cora";
// Count only entries verified since this tab went into the background.
// Keep the cursor through a reconnect, until the matching fold is available.
let receipt: ReturnType<typeof bookmark> | undefined;
const arrival = $("arrival"), review = $<HTMLButtonElement>("arrival-file");
function clearArrival() {
  receipt = undefined;
  arrival.hidden = true;
  review.textContent = $("arrival-count").textContent = "";
  review.removeAttribute("title");
  review.onclick = null;
}
function catchUp() {
  if (!receipt || document.hidden || !shown || !online()) return;
  const summary = arrived(shown, conv, receipt);
  clearArrival();
  if (!summary) return;
  const { replies, steps, path } = summary;
  $("arrival-count").textContent = [
    replies && translate("Replies · {count}", { count: replies }),
    steps && translate("Steps · {count}", { count: steps }),
  ].filter(Boolean).join("   /   ");
  review.hidden = !path;
  if (path) {
    review.textContent = path.split("/").pop()!;
    review.title = path;
    review.onclick = () => {
      clearArrival();
      void island.openPath(path);
    };
  }
  arrival.hidden = false;
}
$("arrival-heading").textContent = translate("While you were away");
$("arrival-close").onclick = () => {
  clearArrival();
  input.focus({ preventScroll: true });
};
$("arrival-jump").textContent = translate("Jump to latest");
$("arrival-jump").onclick = () => {
  clearArrival();
  chat.follow(true);
};
document.addEventListener("visibilitychange", () => {
  if (document.hidden && shown && !receipt) {
    clearArrival();
    receipt = bookmark(shown, conv.last.seq);
  } else if (receipt) status();
});

initAppearance();
names();
grow();
/** A pairing link in the address: taken out of it at once, and put to the person as a question. */
function linked(): void {
  if (!location.hash.startsWith("#pair=")) return;
  const pair = location.hash;
  history.replaceState(null, "", location.pathname);
  session.offer(pair);
}
// (the extension's page takes no link from its address, at its start or later: one is pasted into it)
if (EXTENSION) {
  void session.load().then(named);
  setTimeout(() => {
    if (session.stage.at !== "loading") return;
    const g = $("gate");
    html(g, `<div class="g-card" role="status"><h1>${translate("Io is taking longer to start")}</h1><p>${translate("If you just updated Io, restart your browser and open Io again. Keep the extension installed to preserve your keys.")}</p></div>`);
    $("app").classList.add("gated");
    g.hidden = false;
  }, 6000);
} else {
  void session.load().then(linked);
  // a pairing link opened in a tab that already shows Io changes only the address's #: it counts all the same
  addEventListener("hashchange", linked);
}
document.fonts?.ready.then(() => (chat.drawTear(), island.layout()));
// Time passes: a window closes, a yes grows too old, a request a window covers is not started. What depends on it is
// drawn again every few seconds. (Where this device stands with the door, the client keeps current by itself.)
setInterval(() => shown && (chat.tick(), status()), 5000);
// back from sleep, or back on a network: the connection this page had may be gone without a word, and a dial that
// waits need not. A tab that another one replaced dials again when the person uses it.
addEventListener("online", () => session.wake(false));
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && (session.wake(false), session.wake(true)));
for (const ev of ["pointerdown", "keydown"]) addEventListener(ev, () => session.wake(true), true);
