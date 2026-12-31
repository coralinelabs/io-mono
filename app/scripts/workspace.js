// Offline session boundary. Exercise the real conversation fold, views, file renderers and Studio.
// This is bundled only by showcase.cjs, never by app/build.ts.
import "../src/i18n.ts";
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

// Keep the original carousel order stable in existing scenarios.
if (["json", "report", "inspector"].includes(mode)) {
  samples["/work/Field guide/Zones.json"] = JSON.stringify({
    title: "Field guide",
    zones: [
      { name: "Upper shore", species: ["Barnacles", "Limpets"] },
      { name: "Lower shore", species: ["Anemones", "Sea stars"] },
    ],
    edition: 2,
    proof: true,
  });
  samples["/work/Field guide/Survey.md"] = [
    "# A morning at low tide",
    "Field notes · North cove · 06:45",
    "## The waterline",
    "The tide left a narrow ribbon of kelp along the beach. Three shallow pools still reflected the pale sky.",
    "We sketched each pool twice, once from the path and once from the edge of the rocks.",
    "## Three pools",
    "| Site | Depth | Most common sight |\n| --- | --- | --- |\n| East | 8 cm | Limpets |\n| West | 14 cm | Hermit crabs |\n| Point | 22 cm | Sea stars |",
    "### East ledge",
    "Rows of pale shells followed a crack in the granite. The smallest limpets clustered along the shaded edge.",
    "### West shelf",
    "Under a curtain of bladderwrack, a hermit crab dragged a periwinkle shell across the sand.",
    "### Outer point",
    "A single orange sea star rested against a ledge. Its arms stretched across two empty mussel shells.",
    "## The returning tide",
    "At 08:10 the pools joined again. We marked the new waterline on the original sketch and walked back along the upper path.",
    "## Notes for the next visit",
    "- Repeat the sketches in the afternoon.\n- Compare the shadow line at each ledge.\n- Record changes in kelp cover.",
  ].join("\n\n");
}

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
// Exercise real translated controls alongside long, natural user and agent content.
// The original short English scenarios stay stable across locales for comparison.
const stress = {
  en: {
    prompt: "Could you prepare a field guide for Saturday’s low-tide walk that we can read outdoors without a signal?",
    question: "How should I arrange the **illustrated guide** so we can identify species on the rocky shore?",
    options: [
      {
        label: "Fold the illustrated map into a waterproof pocket booklet",
        note: "Keep the species index on the back cover for quick reference.",
      },
      {
        label: "Make a continuous vertical guide for reading on a phone",
        note: "Group the illustrations by tidal zone and enlarge the identifying details.",
      },
    ],
    request: "Which files should I bring to the intertidal biodiversity survey on Saturday?",
    answer:
      "I’ve grouped the identification notes, georeferenced observations and illustrations by tidal zone. The print edition is ready for review.",
    files: [
      "Illustrated identification guide to invertebrates of the northwestern rocky shore.pdf",
      "Georeferenced observations of spring tides and water temperatures by sampling station.csv",
      "HighResolutionIllustrationsOfIntertidalInvertebratesForThePocketEdition.svg",
      "Field notes and supplementary descriptions of the lower intertidal zone.md",
    ],
  },
  ru: {
    prompt:
      "Подготовь к субботней прогулке во время отлива полевой определитель, которым можно пользоваться без интернета.",
    question:
      "Как лучше оформить **иллюстрированный определитель**, чтобы на каменистом берегу было проще узнавать морских обитателей?",
    options: [
      {
        label: "Карманная книжка с раскладной картой на непромокаемой бумаге",
        note: "На обороте обложки будет алфавитный указатель видов.",
      },
      {
        label: "Вертикальная лента иллюстраций для просмотра на телефоне",
        note: "Сгруппирую виды по приливным зонам и увеличу важные детали.",
      },
    ],
    request: "Какие материалы взять на субботнее исследование биоразнообразия приливно-отливной зоны?",
    answer:
      "Я сгруппировала наблюдения, фотографии беспозвоночных и описания характерных признаков по зонам побережья. Печатную версию уже можно проверить.",
    files: [
      "Иллюстрированный определитель беспозвоночных скалистого побережья северо-западного залива.pdf",
      "Температура воды и высота прилива по станциям гидрометеорологических наблюдений.csv",
      "ВысокодетализированныеИллюстрацииМорскихБеспозвоночныхДляКарманногоИздания.svg",
      "Полевые заметки и дополнительные описания обитателей нижней части литорали.md",
    ],
  },
  "zh-Hans": {
    prompt: "请为周六退潮时的海岸观察活动准备一本野外图鉴，方便我们在没有网络信号的地方随时查阅。",
    question: "为了方便大家在岩石海岸辨认不同潮间带的生物，你希望我怎样编排这本**海岸生物图鉴**？",
    options: [
      {
        label: "制作一本附有折叠地图、可以随身携带的防水口袋图鉴",
        note: "在封底加上按物种名称排列的索引，方便现场快速查找。",
      },
      {
        label: "制作一份适合在手机上单手滑动浏览的纵向电子图鉴",
        note: "按潮间带分区排列插图，放大有助于辨认物种的局部细节。",
      },
    ],
    request: "周六我们要去调查岩石海岸潮间带的生物多样性，需要提前准备哪些资料？",
    answer: "我已经按照潮间带分区整理了物种识别记录、地理坐标和海洋无脊椎动物的细节插图。现在可以检查印刷版了。",
    files: [
      "西北海湾岩石海岸潮间带常见海洋无脊椎动物野外识别图鉴印刷校样.pdf",
      "春季大潮期间各个海岸采样站点的海水温度与潮位变化详细观测记录.csv",
      "适用于便携式口袋图鉴印刷版本的潮间带无脊椎动物高清细节插图.svg",
      "低潮区海洋生物栖息环境与物种识别特征的野外观察笔记及补充说明.md",
    ],
  },
}[document.documentElement.lang];

if (mode === "longfiles") {
  stress.files.forEach((name, i) =>
    list["/work/Field guide"].push({
      name: "0" + (i + 1) + " — " + name,
      dir: false,
      size: [7284165, 189342, 1380456, 10243][i],
    })
  );
  log(who, 240, { type: "say", text: stress.request });
  log(lead, 165, { type: "say", text: stress.answer + "\n\n`/work/Field guide/01 — " + stress.files[0] + "`" });
} else if (mode === "question" || mode === "longchoice") {
  const long = mode === "longchoice";
  log(who, 180, { type: "say", text: long ? stress.prompt : "Can you make a field guide I can take to the beach?" });
  const questions = [
    long ? { text: stress.question, options: stress.options } : {
      text: "Which format should I use for the **first proof**?",
      options: [{ label: "Pocket booklet", note: "Eight folded pages, easy to carry." }, {
        label: "Single sheet",
        note: "One page with all the illustrations side by side.",
      }],
    },
  ];
  const entry = log(lead, 20, { type: "question", questions });
  chat.asks.set(entry.hash, { seq: entry.seq, hash: entry.hash, at: entry.at, by: "lead", questions });
} else if (mode === "destination") {
  log(who, 45, { type: "say", text: "Can we finish the guide with the trial model?" });
  const model = { to: "trial" };
  const entry = log(lead, 20, { type: "model.ask", ...model });
  chat.asks.set(entry.hash, { seq: entry.seq, hash: entry.hash, at: entry.at, by: "lead", model });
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
  freshContext: mode === "destination",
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
  // Synthetic handoffs only. No pairing links, requests or credentials are generated.
  const gates = {
    locked: { at: "approvedLocked", name: "shore" },
    connect: {
      at: "asked",
      does: "join",
      name: "shore",
      link: { box: "fixture", code: "sample", relay: "https://fixture.invalid" },
    },
    pairing: {
      at: "connecting",
      name: "shore",
      label: "Chromium",
      request: "io-connect1.fixture",
      code: "H24KV-6XQF9-J4N8R-P5W2B",
      expires: seed + 8 * 60000,
      nonce: "sample",
    },
  };
  if (Object.hasOwn(gates, mode)) {
    this.stage = gates[mode];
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
Session.prototype.model = () => Promise.resolve(decisions.push("model"));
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
globalThis.__finishReply = () => {
  views.entry(client, "chat", log(lead, 2, { type: "say", text: "The first draft of the spread is ready." }));
  client.agents = [{ name: "lead", state: "idle" }];
  views.agents(client.agents);
};
globalThis.__question = () => {
  const questions = [{ text: stress.question, options: stress.options }];
  const entry = log(lead, 0, { type: "question", questions });
  chat.asks.set(entry.hash, { seq: entry.seq, hash: entry.hash, at: entry.at, by: "lead", questions });
  views.entry(client, "chat", entry);
};
globalThis.__incoming = () => {
  views.entry(client, "chat", log(who, 1, { type: "say", text: "Is the sky blue enough?" }));
};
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
