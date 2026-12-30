import { html } from "../../src/page.ts";
import { shore } from "../../src/shore.ts";
import { interactiveCSV } from "../../src/tables.ts";
import { fileHTML } from "../../src/text.ts";
import { renderStudio } from "../studio.ts";
import { renderCSV, renderDiff } from "../workbench.ts";
import { mountChat, stream } from "./chat.ts";

const frame = () => new Promise<number>(requestAnimationFrame);
const painted = async () => {
  await frame();
  await frame();
};
const root = document.createElement("div");
document.body.append(root);
shore(document.querySelector("canvas")!, true);

// Separate from the timing page. Track actual child mutations and the position of
// each original row, including deletion markers before records and at EOF.
async function checkCSV() {
  const deleted = new Map([[2, 1], [4, 2], [5, 3]]);
  html(root, fileHTML("stations.csv", "Place,Depth\nPier,3\nBay,1\nPoint,2", new Set(), deleted));
  const body = root.querySelector("tbody")!;
  const original = [...body.rows];
  const order = () => [...body.rows].map((row) => original.indexOf(row));
  let mutations = 0;
  const observer = new MutationObserver((entries) => mutations += entries.length);
  observer.observe(body, { childList: true });
  interactiveCSV(root);
  await Promise.resolve();
  const initialMutations = mutations;
  const input = root.querySelector("input")!;
  const filter = (query: string) => {
    input.value = query;
    input.dispatchEvent(new Event("input"));
    return order();
  };
  const filtered = filter("p");
  root.querySelectorAll("th button")[1].dispatchEvent(new MouseEvent("click"));
  const sorted = order();
  const narrowed = filter("po");
  await Promise.resolve();
  mutations = 0;
  filter("point");
  await Promise.resolve();
  observer.disconnect();
  const broadened = filter("p");
  const cleared = filter("");
  return { initialMutations, filtered, sorted, narrowed, mutations, broadened, cleared };
}

// Fixtures are constructed only on their own page. Include data generation in mount time.
function mount(name: "chat" | "stream" | "studio" | "csv" | "diff") {
  if (name === "chat" || name === "stream") {
    root.className = "app";
    mountChat(root, name === "stream");
    return;
  }
  root.className = "specimen";
  root.style.cssText = "position:relative;margin:48px auto;width:90%;max-width:1120px;padding:20px";
  if (name === "studio") {
    renderStudio(root, 51);
    return;
  }
  root.id = "face-file";
  if (name === "csv") {
    // The parser allows 5,000 records per file including the header.
    const files = Array.from({ length: 4 }, (_, part) => {
      const rows = Array.from({ length: 2500 }, (_, i) => {
        const id = part * 2500 + i;
        const station = ["Pier", "Point", "Bay", "Jetty"][id % 4];
        return `${station} ${String(id).padStart(4, "0")},${(id * 137 + 31) % 10000}`;
      });
      return ["Station,Reading", ...rows].join("\n");
    });
    renderCSV(root, files);
  } else {
    const files = Array.from({ length: 10 }, (_, file) => {
      const lines = (revision: number) =>
        Array.from({ length: 125 }, (_, i) => `export const tide${i} = ${file * 125 + i + revision};`);
      return { name: `observations/station-${file + 1}.ts`, before: lines(0), after: lines(1) };
    });
    renderDiff(root, files);
  }
}

function percentile(samples: number[], p: number) {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)];
}

// Largest session of unexpected shifts, with <1 s gaps and a maximum 5 s span.
function cls(entries: PerformanceEntry[]) {
  let result = 0, score = 0, start = 0, last = 0;
  for (const entry of entries) {
    if (entry.entryType !== "layout-shift") continue;
    const shift = entry as PerformanceEntry & { hadRecentInput: boolean; value: number };
    if (shift.hadRecentInput) continue;
    const at = entry.startTime;
    if (at - last >= 1000 || at - start >= 5000 || !score) {
      start = at;
      score = 0;
    }
    score += shift.value;
    last = at;
    result = Math.max(result, score);
  }
  return result;
}

async function begin() {
  const entries: PerformanceEntry[] = [];
  const observer = new PerformanceObserver((list) => entries.push(...list.getEntries()));
  const entryTypes = ["layout-shift", "longtask"];
  if (entryTypes.some((type) => !PerformanceObserver.supportedEntryTypes.includes(type))) {
    throw new Error("Benchmark needs layout-shift and longtask performance entries");
  }
  observer.observe({ entryTypes });
  const times = [await frame()];
  let id: number;
  function sample(time: number) {
    times.push(time);
    id = requestAnimationFrame(sample);
  }
  id = requestAnimationFrame(sample);
  return async () => {
    await frame();
    cancelAnimationFrame(id);
    entries.push(...observer.takeRecords());
    observer.disconnect();
    const intervals = times.slice(1).map((time, i) => time - times[i]);
    const durationMs = times.at(-1)! - times[0];
    const tasks = entries.filter((e) => e.entryType === "longtask" && e.duration > 50);
    return {
      durationMs,
      frames: intervals.length,
      fps: 1000 * intervals.length / durationMs,
      p95FrameMs: percentile(intervals, .95),
      worstFrameMs: Math.max(...intervals),
      missedFrames: intervals.reduce((total, ms) => total + Math.max(0, Math.round(ms * 60 / 1000) - 1), 0),
      longTasks: tasks.length,
      blockingMs: tasks.reduce((total, task) => total + task.duration - 50, 0),
      cls: cls(entries),
    };
  };
}

// Capture the real click/input event before the target's handler. Resolve on the next
// frame after the first paint opportunity, independently of the Playwright transport.
let latency: Promise<number> | undefined;
function measureInput() {
  const start = performance.now();
  latency = painted().then(() => performance.now() - start);
}
root.addEventListener("input", measureInput, true);
root.addEventListener("click", (event) => {
  if ((event.target as Element).closest("th button, [data-zoom]")) measureInput();
}, true);

function scroller() {
  return root.querySelector<HTMLElement>("#scroller, .wb-diff")!;
}

let finish: Awaited<ReturnType<typeof begin>>;
Object.assign(window, {
  bench: {
    checkCSV,
    async mount(name: Parameters<typeof mount>[0]) {
      await document.fonts.ready;
      await painted();
      const stop = await begin();
      const started = performance.now();
      mount(name);
      const syncMs = performance.now() - started;
      await painted();
      const mountMs = performance.now() - started;
      const { longTasks, blockingMs } = await stop();
      const domNodes = document.evaluate("count(//node())", document, null, XPathResult.NUMBER_TYPE).numberValue;
      return { syncMs, mountMs, longTasks, blockingMs, domNodes, elements: root.querySelectorAll("*").length };
    },
    async start() {
      scroller()?.scrollTo(0, 0);
      await painted();
      finish = await begin();
    },
    stop: () => finish(),
    latency() {
      if (!latency) throw new Error("Expected a measured click or input");
      const result = latency;
      latency = undefined;
      return result;
    },
    async scroll() {
      const view = scroller();
      const started = await frame();
      let progress = 0, distance = 0;
      while (progress < 1) {
        progress = Math.min(1, (await frame() - started) / 2400);
        const end = view.scrollHeight - view.clientHeight;
        view.scrollTop = end * (1 - Math.cos(Math.PI * progress)) / 2;
        distance = Math.max(distance, view.scrollTop);
      }
      return { distance };
    },
    stream,
  },
});
