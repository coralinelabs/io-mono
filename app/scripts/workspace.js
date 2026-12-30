// Offline session boundary. Exercise the real conversation fold, views, file renderers and Studio.
// This is bundled only by showcase.cjs, never by app/build.ts.
import { Session } from "../src/session.ts";
import { Chat, Roster } from "../../src/core/log.ts";
import { initial } from "../test/studio_fixture.ts";

const mode = new URL(location.href).searchParams.get("scene");
let views;
const samples = {
  "/work/Field guide/palettes.csv": [
    "Palette,Count",
    "Sky blue,12",
    '"Blue, green",4',
    "Sand,8",
    "Sea glass,6",
    "Moss,2",
    "Pine,5",
    "Slate,3",
  ].join("\n"),
  "/work/Field guide/Brief.md": [
    "# Tidal pools",
    "",
    "A pocket guide to the creatures that live between the high and low tide marks.",
    "",
    "## The first spread",
    "",
    "Start with an overhead view of the shore. Trace a single path from dry rock down to the water’s edge.",
    "",
    "| Zone | Subject | Detail |",
    "| --- | --- | --- |",
    "| Upper | Barnacles | Cones on bare rock |",
    "| Middle | Hermit crab | Borrowed shell |",
    "| Lower | Sea anemone | Tentacles in water |",
    "",
    "## Print notes",
    "",
    "- A6 booklet, 24 pages",
    "- Uncoated paper",
    "- Spot illustrations in blue and green",
    "",
    "> Keep the captions short enough to read on a windy day.",
  ].join("\n"),
};
samples["/work/Field guide/print.ts"] =
  "// Sheet layout for a folded guide\nexport function impose(pages: number) {\n  const sheets = Math.ceil(pages / 4);\n  return Array.from({ length: sheets }, (_, i) => [\n    pages - 2 * i, 1 + 2 * i,\n    2 + 2 * i, pages - 1 - 2 * i,\n  ]);\n}\n";

samples["/work/Field guide/Star.svg"] =
  `<svg xmlns="http://www.w3.org/2000/svg" width="630" height="780" viewBox="0 0 630 780">
 <rect width="630" height="780" fill="#e8dfc4"/><path fill="#224957" d="M32 32h566v716H32z"/>
 <g transform="translate(315 342)" fill="none" stroke="#b4cbb6"><circle r="227" opacity=".4"/><circle r="221" opacity=".4"/><circle r="145" opacity=".15"/>
 ${
    [0, 72, 144, 216, 288].map((a) =>
      `<g transform="rotate(${a})">
 <path fill="#ef9465" stroke="#ffb976" d="M-58 -57 Q-38 -96 -22 -166 T16 -188 Q33 -142 61 -54 Q80 -13 0 14 Q-74 -12 -58 -57Z"/>
 <path d="M0 -190 V0" stroke="#813f36" stroke-width="5" opacity=".7"/>
 ${
        Array.from({ length: 16 }, (_, i) =>
          `<path d="M${-44 + 2.35 * i} -${51 + i * 8} Q0 -${70 + i * 8} ${44 - 2.35 * i} -${
            51 + i * 8
          }" stroke="#ffdfad" stroke-width="4" stroke-dasharray="1 6" stroke-linecap="round"/>`).join("")
      }</g>`
    ).join("")
  }
 <circle r="49" fill="#dd784e" stroke="#ffcb76" stroke-width="8" stroke-dasharray="2 4"/><circle r="28" fill="#a74632" stroke="#efb679" stroke-width="10" stroke-dasharray="4 6"/></g>
 <g text-anchor="middle" fill="#f5e8c8"><text x="315" y="88" letter-spacing="5" font-family="sans-serif" font-size="14">TIDAL POOLS    /    03</text>
 <text x="315" y="650" font-family="serif" font-size="42">The common starfish</text><text x="315" y="695" font-family="serif" font-style="italic" font-size="23">Asterias rubens</text></g></svg>`;

const list = {
  "/work": ["Field guide", "Photo archive", "Research", "Studio"].map((name) => ({ name, dir: true })),
  "/work/Field guide": [
    { name: "Artwork", dir: true },
    { name: "References", dir: true },
    ...Object.entries(samples).map(([key, value]) => ({
      name: key.split("/").pop(),
      dir: false,
      size: new TextEncoder().encode(value).length,
    })),
    { name: "Proof.pdf", dir: false, size: 1043822 },
    { name: "Readme.txt", dir: false, size: 842 },
  ],
};
const seed = Date.now();
const records = [];
const who = { kind: "you", device: "synthetic" };
const lead = { kind: "agent", name: "lead" };
const log = (by, seconds, body) => {
  const item = { seq: records.length, hash: "fixture-" + records.length, at: seed - (seconds * 1000), by, body };
  records.push(item);
  return item;
};
const chat = new Chat("");
if (mode === "question") {
  log(who, 180, { type: "say", text: "Can you make a field guide I can take to the beach?" });
  const questions = [{
    text: "Which format should I use for the **first proof**?",
    options: [{ label: "Pocket booklet", note: "Eight folded pages, easy to carry." }, {
      label: "Single sheet",
      note: "One page with all the illustrations side by side.",
    }],
  }];
  const entry = log(lead, 20, { type: "question", questions });
  chat.asks.set(entry.hash, { seq: entry.seq, hash: entry.hash, at: entry.at, by: "lead", questions });
} else if (mode === "approval") {
  log(who, 35, { type: "say", text: "What version of Python is installed on this computer?" });
  const cmd = { command: "python3 --version", timeout: 30 };
  const entry = log(lead, 24, { type: "request", ...cmd });
  chat.requests.set(entry.hash, { ...entry, ...cmd });
} else if (!["welcome", "nopreview"].includes(mode)) {
  log(who, 240, { type: "say", text: "Which colors should we use for the tide pool guide?" });
  log(lead, 225, { type: "activity", text: "Read Brief.md", path: "/work/Field guide/Brief.md" });
  log(lead, 190, { type: "activity", text: "Checked palettes.csv", path: "/work/Field guide/palettes.csv" });
  log(lead, 165, {
    type: "say",
    text:
      "Start with **sky blue** for open water and **sand** for the shore. They appear most often in the sketches.\n\nSave **sea glass** for the small pools so they stand out on the page.\n\nI used `/work/Field guide/palettes.csv` and `/work/Field guide/Brief.md`.",
  });
  log(who, 78, { type: "say", text: "Can you try that on the first spread?" });
  log(lead, 27, { type: "step", text: "Laying out the first spread" });
}
if (mode === "nopreview") list["/work"] = [];
const decisions = globalThis.__decisionCalls = [];
const client = {
  answer: () => Promise.resolve(decisions.push("answer")),
  decide: () => Promise.resolve(decisions.push("decide")),
  boxId: "fixture",
  me: { id: who.device },
  roster: new Roster("fixture", ""),
  chat,
  entries: { box: [], chat: records },
  agents: [{ name: "lead", state: ["welcome", "nopreview"].includes(mode) ? "idle" : "working" }],
  standing: "current",
  confirmed: { box: -1 },
  hasStudio: true,
  doorNow: () => seed,
  watchScreen: () => Promise.resolve(),
  files: (op, path) => {
    if (op === "list" && path in list) return Promise.resolve(list[path]);
    if (op === "read" && path in samples) return Promise.resolve({ text: samples[path] });
    return Promise.reject(Error("Unlisted path"));
  },
};
Session.prototype.load = async function () {
  // The first conversation layout sets the scroll anchor. Wait for the local fonts
  // here so a fallback font cannot move that anchor between otherwise identical runs.
  await Promise.all(["Inter", "Source Serif 4", "JetBrains Mono"].map((name) => document.fonts.load(`16px "${name}"`)));
  views = this.ev;
  if (mode === "locked") {
    this.stage = { at: "approvedLocked", name: "shore" };
    this.ev.stage(this.stage);
    globalThis.__fixtureReady = true;
    return;
  }
  Object.defineProperty(this, "client", { value: client, configurable: true });
  this.rec = { v: 5, how: { name: "shore", check: "checked" } };
  this.stage = { at: "member", link: "open" };
  this.ev.stage(this.stage);
  await this.ev.open(client);
  if (mode === "streaming") {
    this.ev.delta(
      "lead",
      "The opening spread follows the tide down the rocks. I’m starting with **barnacles** in the upper zone and",
      1,
      true,
    );
  }
  if (mode === "offline" || mode === "reconnecting") {
    Object.defineProperty(this, "client", { value: undefined, configurable: true });
    this.stage = { at: "member", link: mode === "offline" ? "away" : "connecting" };
    this.ev.stage(this.stage);
    const time = Date.now();
    Date.now = () => time + (mode === "offline" ? 35000 : 8500);
    this.ev.stage(this.stage);
  }
  globalThis.__fixtureReady = true;
};
Session.prototype.studio = () => Promise.resolve(initial("mixed"));
Session.prototype.secrets = () => Promise.resolve({ at: seed, vault: { open: seed }, secrets: [] });
Session.prototype.wake = () => {};
client.studio = () => Promise.resolve(initial("mixed"));
if (["team", "activity", "chat", "timeline"].includes(mode)) {
  client.agents.push({ name: "claude", state: "working", graphId: "mixed", seatId: "read", tier: 1 }, {
    name: "codex",
    state: "working",
    graphId: "mixed",
    seatId: "write",
    tier: 1,
  });
  const reviewer = { kind: "agent", name: "claude" };
  const checked = log(reviewer, 25, { type: "step", text: "Verified tidal zones", path: "/work/Field guide/Brief.md" });
  log(reviewer, 19, { type: "ended", how: "done", of: checked.hash });
  log(reviewer, 17, { type: "step", text: "Checking species names" });
  log({ kind: "agent", name: "codex" }, 11, { type: "step", text: "Preparing print layout" });
}
globalThis.__away = () => {
  Object.defineProperty(document, "hidden", { value: true, configurable: true });
  Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
  for (
    const body of [{ type: "activity", text: "Wrote Brief.md", path: "/work/Field guide/Brief.md" }, {
      type: "say",
      text: "I laid out the first spread in `/work/Field guide/Brief.md`. The captions now fit on a single line.",
    }]
  ) {
    const e = log(lead, 2, body);
    views.entry(client, "chat", e);
  }
  client.agents = [{ name: "lead", state: "idle" }];
  views.agents(client.agents);
  delete document.hidden;
  delete document.visibilityState;
  document.dispatchEvent(new Event("visibilitychange"));
};
globalThis.__diff = () => {
  samples["/work/Field guide/print.ts"] = samples["/work/Field guide/print.ts"].replace(
    "const sheets = Math.ceil(pages / 4);",
    "if (pages <= 0) return [];\n  const sheets = Math.ceil(pages / 4);\n  const padded = sheets * 4;",
  ).replaceAll("pages -", "padded -");
  document.querySelector('[data-go="reload-file"]').click();
};
