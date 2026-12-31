import type { Entry } from "../../src/core/log.ts";
import { locale, t } from "./i18n.ts";
import { ICON } from "./icons.ts";
import { composing } from "./ime.ts";
import { opens, type Step } from "./model.ts";
import { html, shown } from "./page.ts";
import { esc, hhmm } from "./text.ts";

export interface TimedStep extends Step {
  durationMs?: number;
}

type RecordEntry = Pick<Entry, "seq" | "by" | "at" | "body" | "hash">;

/** Resolve elapsed time only where both verified entries correspond to the folded step.
 * Parallel work can finish out of order. Adjacent timestamps do not measure a step. */
export function timedSteps(steps: readonly Step[], entries: readonly RecordEntry[]): TimedStep[] {
  const rows: TimedStep[] = steps.map((s) => ({ ...s }));
  const waiting = new Map<string, TimedStep>();
  let start = entries.length;
  for (const row of rows) {
    if (!row.state || row.state === "running") continue;
    const first = entries[row.seq];
    if (first?.body.type !== "step" || first.seq !== row.seq || first.at !== row.at ||
        first.by.kind !== "agent" || first.by.name !== row.agent) continue;
    waiting.set(first.hash, row);
    start = Math.min(start, row.seq + 1);
  }
  for (let i = start; i < entries.length && waiting.size; i++) {
    const end = entries[i];
    if (end?.body.type !== "ended" || end.by.kind !== "agent") continue;
    const row = waiting.get(end.body.of);
    if (!row || row.agent !== end.by.name || end.seq !== i || i <= row.seq) continue;
    waiting.delete(end.body.of);
    const elapsed = end.at - row.at;
    if (row.state === end.body.how && Number.isSafeInteger(elapsed) && elapsed >= 0) row.durationMs = elapsed;
  }
  return rows;
}

const seconds = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
function duration(ms: number) {
  if (ms < 1000) return t("{n} ms", { n: ms });
  if (ms < 60_000) return t("{n} s", { n: seconds.format(ms / 1000) });
  const minutes = Math.floor(ms / 60_000);
  if (minutes >= 60) return t("{h} h {m} min", { h: Math.floor(minutes / 60), m: minutes % 60 });
  const s = Math.floor(ms / 1000) % 60;
  return t("{n} min", { n: minutes }) + (s ? " " + t("{n} s", { n: s }) : "");
}

function row(s: TimedStep, connected: boolean) {
  const state = s.state === "running" && !connected ? undefined : s.state;
  const status = state === "done" ? t("Done") : state === "failed" ? t("Failed") :
    state === "stopped" ? t("Stopped") : state === "running" ? t("Working") : "";
  const file = s.path && opens(s.path) ? `<button type="button" class="work-file" data-file="${esc(s.path)}"
    data-seq="${s.seq}" aria-label="${esc(t("Open {path}", { path: s.path }))}">${ICON.file}${esc(s.path)}</button>` : "";
  const elapsed = s.durationMs === undefined ? "" : `<span class="step-duration">${esc(duration(s.durationMs))}</span>`;
  const date = new Date(s.at);
  const clock = Number.isFinite(date.getTime()) ? `<time datetime="${date.toISOString()}">${esc(hhmm(s.at))}</time>` : "";
  const text = `<p dir="auto">${esc(s.text)}${s.note ? " · " + esc(s.note) : ""}</p>`;
  const body = status ? `<div><span>${esc(status)}</span>${elapsed}${clock}</div>${text}` : `<div>${text}${clock}</div>`;
  return `<li data-state="${esc(state ?? "")}">${body}${file}</li>`;
}

type Context = (agent: string) => number | undefined;

/** The incoming list is newest-first. Keep different parents' workers distinct. */
export function timelineHTML(steps: readonly TimedStep[], connected: boolean, context?: Context): string {
  const groups = new Map<string, TimedStep[]>();
  for (const step of steps) {
    const rows = groups.get(step.agent);
    if (rows) rows.push(step);
    else groups.set(step.agent, [step]);
  }
  const agents = [...groups.keys()].sort((a, b) => Number(b === "lead") - Number(a === "lead"));
  let markup = `<h2>${t("Activity")}</h2>` + (connected ? "" : `<p>${t("Not connected")}</p>`);
  if (!agents.length) return markup + `<p>${t("No recorded steps yet.")}</p>`;
  for (const agent of agents) {
    const rows = groups.get(agent)!;
    const name = shown(agent);
    const label = agent !== "lead" && agents.some((a) => a !== agent && shown(a) === name) ? agent : name;
    const tokens = connected ? context?.(agent) : undefined;
    const capacity = tokens && Number.isSafeInteger(tokens) && tokens > 0
      ? `<span class="timeline-context">${esc(t("Context · {count} tokens", { count: tokens.toLocaleString(locale) }))}</span>` : "";
    markup += `<details class="timeline" open data-agent="${esc(agent)}"><summary>
      <span class="timeline-mark" aria-hidden="true">${agent === "lead" ? ICON.spark : ICON.team}</span>
      <span class="timeline-info"><bdi>${esc(label)}</bdi>
        <span>${esc(t("Steps · {count}", { count: rows.length }))}</span>${capacity}</span>
      ${ICON.next}</summary><ol role="list">${rows.map((step) => row(step, connected)).join("")}</ol></details>`;
  }
  return markup;
}

// A refresh with no new information must not move the keyboard cursor or text selection.
const drawn = new WeakMap<Element, string>();
export function drawTimelines(pane: HTMLElement, steps: readonly TimedStep[], connected: boolean, context?: Context) {
  const markup = timelineHTML(steps, connected, context);
  if (pane.firstElementChild && drawn.get(pane.firstElementChild) === markup) return;
  const collapsed = new Set([...pane.querySelectorAll<HTMLDetailsElement>(".timeline:not([open])")].map((d) => d.dataset.agent));
  const focused = pane.querySelector<HTMLElement>(":focus");
  const agent = focused?.closest<HTMLElement>(".timeline")?.dataset.agent;
  const top = focused?.getBoundingClientRect().top;
  const scroll = pane.scrollTop;
  html(pane, markup);
  drawn.set(pane.firstElementChild!, markup);
  const groups = [...pane.querySelectorAll<HTMLDetailsElement>(".timeline")];
  for (const [i, group] of groups.entries()) {
    group.open = !collapsed.has(group.dataset.agent);
    group.querySelector("summary")!.onkeydown = (e) => {
      if (e.defaultPrevented || composing(e) || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
      const next = e.key === "Home" ? 0 : e.key === "End" ? groups.length - 1 :
        e.key === "ArrowUp" ? (i || groups.length) - 1 : e.key === "ArrowDown" ? (i + 1) % groups.length : -1;
      if (next >= 0) groups[next].querySelector("summary")!.focus();
      else if (e.key === "ArrowLeft" || e.key === "ArrowRight") group.open = e.key === "ArrowRight";
      else return;
      e.preventDefault();
    };
  }
  pane.scrollTop = scroll;
  if (agent === undefined || top === undefined) return;
  const same = groups.find((d) => d.dataset.agent === agent);
  const file = [...(same?.querySelectorAll<HTMLElement>(".work-file") ?? [])].find((b) => b.dataset.seq === focused?.dataset.seq);
  const next = file ?? (same ?? groups[0])?.querySelector("summary");
  if (!next) return;
  next.focus({ preventScroll: true });
  pane.scrollTop += next.getBoundingClientRect().top - top;
}
