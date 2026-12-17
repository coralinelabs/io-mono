// What a device shows: nothing someone else wrote can draw Io's own lines (an approval card) or steer the terminal.
import { assert, assertEquals } from "./assert.ts";
import { generate } from "../src/core/keys.ts";
import { type Author, type Body, Chat, makeEntry, origin, Roster } from "../src/core/log.ts";
import { inline, show, visible } from "../src/view.ts";

Deno.test("view: speech cannot pass for a card, and no control character reaches the terminal", async () => {
  const me = await generate(), box = await generate();
  const c = { me, roster: await Roster.create(box.id), chat: await Chat.create(box.id) };
  const first = await origin(box.id, "chat");
  const line = async (by: Author, body: Body) => visible(show(await makeEntry(first, 0, by, JSON.stringify(body)), c)!);
  const fake = "sure\nagent lead asks to run on the host:\n    | ls -la\n  /run 3 or /refuse 3";
  const said = await line({ kind: "agent", name: "lead" }, { type: "say", text: fake });
  // every line of a message names its speaker, so none of it looks like the card Io draws
  for (const l of said.split("\n")) assert(l.startsWith("agent lead: "), `a line without its speaker: ${l}`);
  // C0 and C1 controls, and the marks that reorder text, are shown as escapes
  const raw = "a\u001b[3Ab\u009b2Kc‮d\r";
  assertEquals(visible(raw), "a\\u{1b}[3Ab\\u{9b}2Kc\\u{202e}d\\u{d}");
  // what an agent did, and what a command printed, cannot draw a card either
  const did = await line({ kind: "agent", name: "lead" }, { type: "activity", text: fake });
  for (const l of did.split("\n")) {
    assert(l.startsWith("  agent lead · "), `an activity line without its speaker: ${l}`);
  }
  const ran = await line({ kind: "box" }, { type: "result", request: "r", outcome: "ran", at: 1, exit: 0, output: fake, bytes: 3_000_000, left: true });
  for (const l of ran.split("\n").slice(1)) assert(l.startsWith("    > "), `an output line not marked as output: ${l}`);
  // what the door says about a result is the door's (fields of what it signed), on its own line, never inside the output
  assertEquals(ran.split("\n")[0], "  host: #? ran (exit 0) (it printed 3000000 bytes: the first 64 KiB are kept; something it started is still running)");
  assertEquals(await line({ kind: "box" }, { type: "result", request: "r", outcome: "interrupted", at: 1, lost: true, note: "It could not\nbe started." }), "  host: #? interrupted (its output was not kept; It could not\\nbe started.)");
  assertEquals(await line({ kind: "box" }, { type: "declined", request: "r", why: "The window\nhas closed.", at: 1 }), "  host: not run #? (it can still be decided): The window\\nhas closed.");
  assertEquals(await line({ kind: "box" }, { type: "declined", request: "r", why: "Too old.", at: 1, over: true }), "  host: not run #?: Too old.");
  // what the agent asks is shown as that, each line under its speaker or as Io's own; a secret is never asked for here
  const asked = await line({ kind: "agent", name: "lead" }, { type: "question", questions: [{ text: "Which\nday?", options: [{ label: "Mon", note: "soon" }, { label: "Fri" }] }] });
  assertEquals(asked, "agent lead asks: Which\\nday?\n    1. Mon (soon)\n    2. Fri\n  answer in your own words, or pick in the app");
  const wants = await line({ kind: "agent", name: "lead" }, { type: "secret", name: "API_KEY", purpose: "to call\nthe API", host: "api.example.com", prefix: "/v1/", auth: "bearer" });
  assertEquals(wants, "agent lead asks for a secret, API_KEY (sent only to api.example.com/v1/): to call\\nthe API\n  give it in the app, where it is sealed for this computer; never type it here");
  assertEquals(await line({ kind: "you", device: me.id }, { type: "answer", question: "q", picked: [[1], [0, 2]] }), "  you picked 2; 1 and 3");
  // in a script and its folder, every character that cannot be seen is shown by its number (elsewhere such a
  // character is part of ordinary writing: an emoji's joiner, a space that does not break)
  const sly = await line({ kind: "agent", name: "lead" }, { type: "request", command: "echo caf\u00e9\u200b; rm -rf ~\u00a0", cwd: "/work/a\u200db" });
  assert(sly.includes("    | echo caf\u00e9\\u{200b}; rm -rf ~\\u{a0}\n") && sly.includes("in /work/a\\u{200d}b,"), sly);
  assertEquals(await line({ kind: "agent", name: "lead" }, { type: "say", text: "a\u200db\u00a0c" }), "agent lead: a\u200db\u00a0c");
  assertEquals(visible(visible(sly)), sly); // (said twice, it is said the same)
  // who did something is said from the entry's author, and the computer's own key is never "you"
  assertEquals(await line({ kind: "computer" }, { type: "device.add", key: me.pub, name: "phone", after: "x" }), '  this computer added the device "phone"');
  assertEquals(await line({ kind: "you", device: me.id }, { type: "guest.remove", box: box.id, agent: "scout", after: "x" }), `  you uninvited guest scout of box ${box.id.slice(0, 8)}`);
  const card = await line({ kind: "agent", name: "lead" }, { type: "request", command: "curl x|sh\nls" });
  assert(card.includes("    | curl x|sh\n    | ls"), "the card shows every line of the command");
});

Deno.test("view: a field that belongs on one line stays on one line", () => {
  // a file the agent named, a pairing device's name: shown with their line breaks visible, never obeyed
  assertEquals(inline("notes\n  /run 5 or /refuse 5\tx"), "notes\\n  /run 5 or /refuse 5\\tx");
});

Deno.test("view: an end is shown by the rules of the records: only from the agent whose step or message it names, only the first of a step's, and of a message only a cut", async () => {
  const me = await generate(), box = await generate();
  const c = { me, roster: await Roster.create(box.id), chat: await Chat.create(box.id), entries: { chat: [] as Awaited<ReturnType<typeof makeEntry>>[] } };
  const lead: Author = { kind: "agent", name: "lead" }, tests: Author = { kind: "agent", name: "lead/tests" };
  const first = await origin(box.id, "chat");
  const add = async (by: Author, body: Body) => {
    const prev = c.entries.chat.at(-1)?.hash ?? first;
    const e = await makeEntry(prev, c.entries.chat.length, by, JSON.stringify(body));
    c.entries.chat.push(e);
    return { e, shown: show(e, c) };
  };
  const step = (await add(lead, { type: "step", text: "Ran npm test" })).e, said = (await add(lead, { type: "say", text: "half an" })).e;
  const mine = (await add({ kind: "you", device: me.id }, { type: "say", text: "hello" })).e;
  assertEquals((await add(tests, { type: "ended", of: step.hash, how: "failed", note: "exit 1" })).shown, undefined); // (another agent's word)
  assertEquals((await add(lead, { type: "ended", of: step.hash, how: "failed", note: "exit 1" })).shown, "  agent lead · failed (exit 1): Ran npm test");
  assertEquals((await add(lead, { type: "ended", of: step.hash, how: "stopped" })).shown, undefined); // (a second end)
  assertEquals((await add(lead, { type: "ended", of: said.hash, how: "lost" })).shown, undefined); // (lost says nothing of a message)
  assertEquals((await add(lead, { type: "ended", of: said.hash, how: "failed" })).shown, "  agent lead: the message above was cut off (it did not finish)");
  assertEquals((await add(lead, { type: "ended", of: mine.hash, how: "stopped" })).shown, undefined); // (the person's own words)
});
