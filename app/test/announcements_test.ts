import { assertEquals } from "../../test/assert.ts";
import { type Body, Chat, Roster } from "../../src/core/log.ts";
import { announcement } from "../src/announcements.ts";

const lead = { kind: "agent", name: "lead" } as const;
const helper = { kind: "agent", name: "lead/worker" } as const;
const state = () => ({
  logs: { chat: new Chat("origin"), roster: new Roster("box", "origin") },
  now: 10, confirmed: -1, live: true,
});
const decision = { region: "decision-status", message: "A decision needs your attention." };

Deno.test("only the lead's live, recorded reply produces a private completion notice", () => {
  const at = state();
  const reply = { hash: "reply", by: lead, body: { type: "say", text: "confidential" } } as const;
  assertEquals(announcement(reply, at), { region: "reply-status", message: "Reply ready." });
  assertEquals(announcement(reply), undefined);
  assertEquals(announcement(reply, { ...at, live: false }), undefined);
  assertEquals(announcement({ ...reply, by: helper }, at), undefined);
  assertEquals(announcement({ ...reply, by: { kind: "you", device: "here" } }, at), undefined);
  assertEquals(announcement({ ...reply, body: { type: "activity", text: "private" } }, at), undefined);
  assertEquals(announcement({ ...reply, body: { type: "stop", target: "lead" } }, at), undefined);
});

Deno.test("only pending decisions produce a generic notice without names, prompts or secrets", () => {
  const at = state(), hash = "q";
  const bodies: Body[] = [
    { type: "question", questions: [{ text: "private?", options: [{ label: "private" }] }] },
    { type: "secret", name: "private", purpose: "private" },
    { type: "model.ask", to: "private" },
  ];
  for (const body of bodies) {
    const entry = { hash, by: helper, body };
    assertEquals(announcement(entry, at), undefined);
    at.logs.chat.asks.set(hash, { hash, seq: 2, at: 1, by: helper.name });
    assertEquals(announcement(entry, at), decision);
    assertEquals(announcement(entry, { ...at, live: false }), undefined);
    at.logs.chat.asks.get(hash)!.end = { how: "stopped", seq: 3 };
    assertEquals(announcement(entry, at), undefined);
    at.logs.chat.asks.clear();
  }
});

Deno.test("a script notice follows the current verified card state", () => {
  const at = state(), hash = "request";
  const entry = { hash, by: lead, body: { type: "request", command: "confidential" } } as const;
  const declined = { hash: "declined", by: { kind: "box" }, body: { type: "declined", request: hash, at: 2, why: "private" } } as const;
  assertEquals(announcement(entry, at), undefined);
  const request = { hash, at: 1, seq: 1, command: entry.body.command, by: lead };
  at.logs.chat.requests.set(hash, request);
  assertEquals(announcement(entry, at), decision);
  assertEquals(announcement(declined, at), decision);
  for (const status of [{ stopped: true }, { over: true }] as const) {
    at.logs.chat.requests.set(hash, { ...request, ...status });
    assertEquals(announcement(declined, at), undefined);
    assertEquals(announcement(entry, at), undefined);
  }
});
