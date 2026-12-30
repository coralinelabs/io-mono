import { assert, assertEquals } from "../../test/assert.ts";
import { type TimedStep, timedSteps, timelineHTML } from "../src/timelines.ts";

type RecordEntry = Parameters<typeof timedSteps>[1][number];
const start = (seq: number, name: string): RecordEntry => ({
  seq, at: seq * 1000, hash: "start-" + seq, by: { kind: "agent", name }, body: { type: "step", text: "Working" },
});
const end = (seq: number, name: string, of: number): RecordEntry => ({
  seq, at: seq * 1000, hash: "end-" + seq, by: { kind: "agent", name }, body: { type: "ended", how: "done", of: "start-" + of },
});
const step = (seq: number, agent: string): TimedStep => ({ seq, at: seq * 1000, agent, state: "done", text: "Working" });

Deno.test("durations follow matching step hashes and agents across parallel work, without altering the fold", () => {
  const list = [step(1, "scout"), step(0, "lead")];
  const entries = [start(0, "lead"), start(1, "scout"), end(2, "lead", 1), end(3, "scout", 1), end(4, "lead", 0)];
  assertEquals(timedSteps(list, entries).map((s) => s.durationMs), [2000, 4000]);
  assert(!list.some((s) => "durationMs" in s));
  assertEquals(timedSteps(list, entries.slice(0, 3)), list);
});

Deno.test("missing, mismatched, open or clock-reversed steps have no invented duration", () => {
  const row = step(0, "lead"), first = start(0, "lead"), last = end(1, "lead", 0);
  const entries = [first, last];
  for (const state of ["running", undefined, "stopped", "failed"] as const) {
    assertEquals(timedSteps([{ ...row, state }], entries)[0].durationMs, undefined);
  }
  assertEquals(timedSteps([row], [first, { ...last, at: -1 }]), [row]);
  assertEquals(timedSteps([row], [{ ...first, hash: "unrelated" }, last]), [row]);
  assertEquals(timedSteps([row], [{ ...first, at: 5 }, last]), [row]);
  assertEquals(timedSteps([row], [first, { ...last, at: 0 }])[0].durationMs, 0);
});

Deno.test("activity groups helpers independently, distinguishes model capacity from elapsed time and preserves safe paths", () => {
  const rows: TimedStep[] = [
    { ...step(3, "x/tests"), text: "<newest>", note: "<img>", path: "/work/<tests>/a.md", durationMs: 1500 },
    { ...step(2, "y/tests"), text: "older", path: "/work/../private" },
    { ...step(1, "x/tests"), text: "oldest" },
    { ...step(0, "lead"), text: "In progress", state: "running" },
  ];
  const live = timelineHTML(rows, true, (agent) => agent === "lead" ? 8192 : undefined);
  assertEquals(live.match(/<details /g)?.length, 3);
  assertEquals(live.match(/<li /g)?.length, 4);
  assert(live.indexOf('data-agent="lead"') < live.indexOf('data-agent="x/tests"'));
  assert(live.includes(">x/tests<") && live.includes(">y/tests<"));
  assert(live.indexOf("&lt;newest&gt;") < live.indexOf("oldest"));
  assert(live.includes("&lt;img&gt;") && live.includes('data-file="/work/&lt;tests&gt;/a.md"'));
  assert(!live.includes("<img>") && !live.includes("private"));
  assert(live.includes("Context · 8,192 tokens") && live.includes("1.5 s") && live.includes('data-state="running"'));
  const offline = timelineHTML(rows, false);
  assert(!offline.includes("tokens") && !offline.includes('data-state="running"'));
  assert(offline.includes("Not connected") && offline.includes("1.5 s"));
  assert(timelineHTML([], true).includes("No recorded steps yet."));
});

Deno.test("terminal states, time units and unavailable context remain distinct", () => {
  const markup = timelineHTML([
    { ...step(3, "scout"), state: "stopped", durationMs: 0 },
    { ...step(2, "scout"), state: "failed", durationMs: 61_000 },
    { ...step(1, "scout"), state: "done", durationMs: 3_720_000 },
    { ...step(0, "scout"), state: undefined },
  ], true, () => NaN);
  assert(markup.includes("Stopped") && markup.includes("0 ms"));
  assert(markup.includes("Failed") && markup.includes("1 min 1 s"));
  assert(markup.includes("Done") && markup.includes("1 h 2 min"));
  assert(!markup.includes("tokens"));
  assertEquals(markup.match(/class="step-duration"/g)?.length, 3);
});
