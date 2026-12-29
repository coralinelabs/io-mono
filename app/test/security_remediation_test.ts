// App-side regression tests for composer command attachment guards and control-command turn isolation.
import { assertEquals } from "../../test/assert.ts";
import { Chat, type Entry, makeEntry, Roster, spell, statement } from "../../src/core/log.ts";
import { computer, genesisOf, lead, newBox, you } from "../../test/world.ts";
import { generate } from "../../src/core/keys.ts";
import { said } from "../src/commands.ts";
import { acceptsAttachments } from "../src/files.ts";
import { Conversation, quiet } from "../src/model.ts";

Deno.test("composer command guard blocks attachments on bare /goal and case-insensitive control commands", () => {
  const blocked = [
    "/goal",
    "/goal status",
    "/goal STATUS",
    "/goal clear",
    "/goal CLEAR",
    "/goal pause",
    "/goal PAUSE",
    "/goal resume",
    "/goal RESUME",
    "/plan",
    "/plan off",
    "/plan OFF",
    "/clear",
    "/compact",
  ];
  for (const text of blocked) {
    const cmd = said(text);
    assertEquals(Boolean(cmd && !acceptsAttachments(cmd.name, cmd.rest)), true, `expected ${text} to block attachments`);
    assertEquals(quiet(text), true, `expected ${text} to be a quiet control command`);
  }

  const allowed = [
    "/goal write a summary",
    "/goal pause deployment",
    "/plan ship v1",
    "/plan off-by-one bug",
    "/tmp/notes.md",
    "/clear the kitchen table",
  ];
  for (const text of allowed) {
    const cmd = said(text);
    assertEquals(!cmd || acceptsAttachments(cmd.name, cmd.rest), true, `expected ${text} to allow attachments`);
    assertEquals(quiet(text), false, `expected ${text} not to be a quiet control command`);
  }
});

Deno.test("Conversation keeps /goal status, /goal pause, /goal clear, and /plan off attached to their own turn while an earlier prompt is still answering", async () => {
  const keys = await newBox(), dev = await generate();
  const roster = await Roster.create(keys.id);
  const g = await makeEntry(roster.head, 0, { kind: "box" }, spell(genesisOf(keys.pub)));
  await roster.apply(g);
  const add = await statement(keys.root, keys.id, { type: "device.add", key: dev.pub, name: "Laptop", after: roster.after });
  await roster.apply(await makeEntry(roster.head, 1, computer, add.text, add.sig));
  const chat = await Chat.create(keys.id);

  const entries: Entry[] = [];
  let seq = 0;
  const push = async (by: Parameters<typeof makeEntry>[2], body: Parameters<typeof spell>[0]) => {
    const e = await makeEntry(chat.head, seq++, by, spell(body));
    await chat.apply(e, roster);
    entries.push(e);
    return e;
  };

  const conv = new Conversation();
  const feed = (e: typeof entries[number]) => conv.add(e, chat);

  // 1. User sends a real task "Build a table" — lead has not answered yet.
  const eTask = await push(you(dev), { type: "say", text: "Build a table" });
  feed(eTask);
  assertEquals(conv.answering()?.you?.text, "Build a table");

  // 2. While "Build a table" is still running, user checks /goal.
  const eGoal = await push(you(dev), { type: "say", text: "/goal" });
  feed(eGoal);
  assertEquals(conv.answering()?.you?.text, "Build a table");

  // 3. Lead emits /goal step -> ended(done, no note) -> concurrent running-turn activity -> direct status reply say.
  const eStep = await push(lead, { type: "step", text: "Looked at the goal" });
  feed(eStep);
  const eEnd = await push(lead, { type: "ended", of: eStep.hash, how: "done" });
  feed(eEnd);
  const eWork = await push(lead, { type: "activity", text: "Building table" });
  const workTurn = feed(eWork);
  assertEquals(workTurn.you?.text, "Build a table", "concurrent tool activity must attach to the active task");
  const eStatus = await push(lead, { type: "say", text: "Goal: Ship v1\nStatus: active" });
  const landed = feed(eStatus);

  assertEquals(landed.you?.text, "/goal", "/goal status reply must land on the /goal turn even after a concurrent activity");
  assertEquals(conv.answering()?.you?.text, "Build a table", "active task must remain the answering turn");
  assertEquals(conv.turns[0].steps.length, 1, "Build a table receives its own concurrent activity only");
  assertEquals(conv.turns[0].items.length, 0, "Build a table must not receive /goal status reply");
  assertEquals(conv.turns[1].steps[0]?.text, "Looked at the goal");
  assertEquals(conv.turns[1].items[0]?.kind === "say" ? conv.turns[1].items[0].line.text : "", "Goal: Ship v1\nStatus: active");

  // 4. User runs /goal clear when there is no text reply (ended with note "Done") -> must NOT steal the upcoming model answer.
  const eClear = await push(you(dev), { type: "say", text: "/goal CLEAR" });
  feed(eClear);
  const eClearStep = await push(lead, { type: "step", text: "Cleared the goal" });
  feed(eClearStep);
  const eClearEnd = await push(lead, { type: "ended", of: eClearStep.hash, how: "done", note: "Done" });
  feed(eClearEnd);
  assertEquals(conv.answering()?.you?.text, "Build a table");

  // 5. Lead finishes "Build a table" — answer lands on turn 0 ("Build a table").
  const eAnswer = await push(lead, { type: "say", text: "Here is your table." });
  const ansTurn = feed(eAnswer);
  assertEquals(ansTurn.you?.text, "Build a table");
  assertEquals(conv.turns[0].items[0]?.kind === "say" ? conv.turns[0].items[0].line.text : "", "Here is your table.");

  // 6. Full reload from Conversation.from() must produce the exact same turn layout.
  const reloaded = Conversation.from(entries, chat);
  assertEquals(reloaded.turns.length, 3);
  assertEquals(reloaded.turns[0].items[0]?.kind === "say" ? reloaded.turns[0].items[0].line.text : "", "Here is your table.");
  assertEquals(reloaded.turns[1].items[0]?.kind === "say" ? reloaded.turns[1].items[0].line.text : "", "Goal: Ship v1\nStatus: active");
  assertEquals(reloaded.turns[2].steps[0]?.text, "Cleared the goal");
  assertEquals(reloaded.turns[2].items.length, 0);

  // 7. Legacy v0.3.7 box: /goal clear ends `done` with no note and no status say; an intervening lead step or new user prompt
  // must clear #nextCmdReply so the next real answer lands on its own turn instead of the old /goal clear turn.
  const eLegacyClear = await push(you(dev), { type: "say", text: "/goal clear" });
  feed(eLegacyClear);
  const eLegacyStep = await push(lead, { type: "step", text: "Cleared the goal" });
  feed(eLegacyStep);
  const eLegacyEnd = await push(lead, { type: "ended", of: eLegacyStep.hash, how: "done" });
  feed(eLegacyEnd);
  const eNextPrompt = await push(you(dev), { type: "say", text: "Next real question" });
  feed(eNextPrompt);
  const eNextAns = await push(lead, { type: "say", text: "Next real answer" });
  const landedNext = feed(eNextAns);
  assertEquals(landedNext.you?.text, "Next real question");
});
