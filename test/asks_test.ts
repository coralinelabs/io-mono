// What the box's own agent asks the person (SPEC §5.3): a card of questions with things to pick, and a secret by its
// name. All of it is conversation, read from the chat alone: what is open, and what ended it. No entry holds a secret.
import { assert, assertEquals, assertRejects } from "./assert.ts";
import type { Body, Question } from "../src/core/log.ts";
import { lead, world, you } from "./world.ts";

const WHICH: Question = { text: "Which one?", options: [{ label: "The first" }, { label: "The second", note: "slower" }, { label: "Neither" }] };
const card = (...questions: unknown[]) => ({ type: "question", questions }) as Body;
const Q = card(WHICH);
const guest = (box: string) => ({ kind: "guest" as const, box, agent: "scout" });

Deno.test("asks: the box's own agent asks, one of the person's devices answers, once, with what was offered", async () => {
  const w = await world(), laptop = await w.device("laptop"), phone = await w.device("phone");
  const q = await w.chatLog(lead, Q);
  assertEquals(w.chat.open("lead"), q.hash);
  assertEquals(w.chat.asks.get(q.hash)?.questions?.[0].options.map((o) => o.label), ["The first", "The second", "Neither"]);
  // an answer picks, for each question, places among what it offers: one of them, unless the question takes more
  const no = (picked: unknown, by = you(laptop)) => assertRejects(() => w.chatLog(by, { type: "answer", question: q.hash, picked } as Body), "picks among");
  for (const bad of [[], [[]], [[3]], [[-1]], [[0, 1]], [[1, 0]], [[1, 1]], "0", [0], [["0"]], [[0], [1]]]) await no(bad);
  await assertRejects(() => w.chatLog(you(laptop), { type: "answer", question: q.hash, picked: [[0.5]] }), "malformed"); // (no entry holds half a number)
  await assertRejects(() => w.chatLog(lead, { type: "answer", question: q.hash, picked: [[0]] }), "only you answer");
  await assertRejects(() => w.chatLog({ kind: "box" }, { type: "answer", question: q.hash, picked: [[0]] }), "only you answer");
  await assertRejects(() => w.chatLog(you(laptop), { type: "answer", question: w.roster.head, picked: [[0]] }), "no such question");
  assertEquals(w.chat.asks.get(q.hash)?.end, undefined);
  const a = await w.chatLog(you(phone), { type: "answer", question: q.hash, picked: [[1]] });
  assertEquals(w.chat.asks.get(q.hash)?.end, { how: "answered", seq: a.seq, picked: [[1]], device: phone.id });
  assertEquals(w.chat.open("lead"), undefined);
  // the first answer is the answer: a second device's comes too late, and so does the same one again
  await assertRejects(() => w.chatLog(you(laptop), { type: "answer", question: q.hash, picked: [[0]] }), "no such question is open");
  // several, where the question says so: in ascending order, each once
  const many = await w.chatLog(lead, card({ ...WHICH, multiple: true }));
  await assertRejects(() => w.chatLog(you(laptop), { type: "answer", question: many.hash, picked: [[2, 0]] }), "picks among");
  await w.chatLog(you(laptop), { type: "answer", question: many.hash, picked: [[0, 2]] });
  assertEquals(w.chat.asks.get(many.hash)?.end?.how, "answered");
});

Deno.test("asks: up to four questions are one card, answered as a whole: every question has its pick, and one that takes one pick takes one", async () => {
  const w = await world(), laptop = await w.device("laptop");
  const port: Question = { text: "And the port?", options: [{ label: "5432" }, { label: "15432" }] };
  const tags: Question = { text: "Which tags?", options: [{ label: "a" }, { label: "b" }, { label: "c" }], multiple: true };
  const three = await w.chatLog(lead, card(WHICH, port, tags));
  assertEquals(w.chat.asks.get(three.hash)?.questions?.map((q) => [q.text, q.options.length, q.multiple]), [["Which one?", 3, undefined], ["And the port?", 2, undefined], ["Which tags?", 3, true]]);
  const answer = (picked: unknown) => w.chatLog(you(laptop), { type: "answer", question: three.hash, picked } as Body);
  // not a part of the card, nor more than it asks; a place the question does not have; two picks where one is taken
  for (const bad of [[[0]], [[0], [1]], [[0], [1], [0], [0]], [[0], [2], [0]], [[0, 1], [1], [0]], [[0], [0, 1], [0]], [[0], [1], []], [[0], [1], [1, 0]]]) {
    await assertRejects(() => answer(bad), "picks among");
  }
  assertEquals(w.chat.asks.get(three.hash)?.end, undefined);
  const a = await answer([[2], [0], [0, 2]]);
  assertEquals(w.chat.asks.get(three.hash)?.end, { how: "answered", seq: a.seq, picked: [[2], [0], [0, 2]], device: laptop.id });
  // one to four of them
  await assertRejects(() => w.chatLog(lead, card()), "one to four questions");
  await assertRejects(() => w.chatLog(lead, card(WHICH, port, tags, WHICH, port)), "one to four questions");
  await assertRejects(() => w.chatLog(lead, { type: "question", questions: WHICH } as unknown as Body), "one to four questions");
  await w.chatLog(lead, card(WHICH, port, tags, WHICH));
  // two questions of a card may offer the same thing: only within one question must they differ
  await w.chatLog(lead, card(port, { ...port, text: "And the other port?" }));
});

Deno.test("asks: a question is plain text with two to six things to pick, no two called the same, and only this box's agents ask", async () => {
  const w = await world();
  const ask = (b: unknown, by: Parameters<typeof w.chatLog>[0] = lead) => w.chatLog(by, b as Body, null, JSON.stringify(b));
  const one = (q: unknown) => ask({ type: "question", questions: [q] });
  const opts = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `option ${i}` }));
  await assertRejects(() => one({ text: "?", options: opts(1) }), "two to six");
  await assertRejects(() => one({ text: "?", options: opts(7) }), "two to six");
  await assertRejects(() => one({ text: "", options: opts(2) }), "empty or too long");
  await assertRejects(() => one({ text: "x".repeat(2001), options: opts(2) }), "empty or too long");
  await assertRejects(() => one({ text: "a\u001b[2Jb", options: opts(2) }), "plain text");
  await assertRejects(() => one({ text: "?", options: [{ label: "a" }, { label: "a" }] }), "called the same");
  await assertRejects(() => one({ text: "?", options: [{ label: "a\nb" }, { label: "c" }] }), "one line");
  await assertRejects(() => one({ text: "?", options: [{ label: "x".repeat(81) }, { label: "c" }] }), "empty or too long");
  await assertRejects(() => one({ text: "?", options: [{ label: "a", note: "" }, { label: "c" }] }), "empty or too long");
  // one spelling: a question's and an option's fields in their order, and nothing beside them; `multiple` is said only when it holds
  await assertRejects(() => one({ text: "?", options: [{ note: "n", label: "a" }, { label: "c" }] }), "fields are not the ones");
  await assertRejects(() => one({ text: "?", options: [{ label: "a", value: 1 }, { label: "c" }] }), "fields are not the ones");
  await assertRejects(() => one({ text: "?", options: ["a", "b"] }), "malformed");
  await assertRejects(() => one({ text: "?", options: opts(2), multiple: false }), "bad question");
  await assertRejects(() => one({ options: opts(2), text: "?" }), "fields are not the ones");
  await assertRejects(() => one("?"), "malformed");
  await assertRejects(() => ask({ type: "question", text: "?", options: opts(2) }), "fields are not the ones"); // (a question outside a card)
  await assertRejects(() => ask({ type: "question", questions: [{ text: "?", options: opts(2) }], multiple: true }), "fields are not the ones");
  // a guest has its words and the shared folder; the box's own notes and the person ask nothing this way either
  const other = await world();
  for (const by of [guest(other.box.id), { kind: "box" as const }, you(await w.device("laptop"))]) {
    await assertRejects(() => ask({ type: "question", questions: [{ text: "?", options: opts(2) }] }, by), "only this box's own agents");
    await assertRejects(() => ask({ type: "secret", name: "TOKEN", purpose: "for a thing" }, by), "only this box's own agents");
  }
  // a question may have lines, and a note too
  const before = w.chat.asks.size;
  const q = await one({ text: "First line\nsecond line", options: [{ label: "a", note: "one\ntwo" }, { label: "b" }], multiple: true });
  assertEquals(w.chat.asks.get(q.hash)?.questions?.[0].multiple, true);
  assertEquals(w.chat.asks.size, before + 1);
});

Deno.test("asks: what is open ends with the person's own words, a stop of it or of its agent, or the same agent's next question", async () => {
  const w = await world(), laptop = await w.device("laptop");
  const worker = { kind: "agent" as const, name: "lead/tests" };
  // the person's own words are the answer to what is open: everything open is closed by them
  const q1 = await w.chatLog(lead, Q), q2 = await w.chatLog(worker, Q);
  assertEquals([w.chat.open("lead"), w.chat.open("lead/tests")], [q1.hash, q2.hash]);
  await w.chatLog(lead, { type: "say", text: "still thinking" });
  await w.chatLog({ kind: "box" }, { type: "say", text: "a note of the box's own" });
  assertEquals(w.chat.asks.get(q1.hash)?.end, undefined); // (nobody's words but the person's close anything)
  const said = await w.chatLog(you(laptop), { type: "say", text: "neither, do it the third way" });
  assertEquals(w.chat.asks.get(q1.hash)?.end, { how: "said", seq: said.seq });
  assertEquals(w.chat.asks.get(q2.hash)?.end, { how: "said", seq: said.seq });
  await assertRejects(() => w.chatLog(you(laptop), { type: "answer", question: q1.hash, picked: [[0]] }), "no such question is open");
  // a stop of the question itself, or of the agent that asked: and of no other agent's question
  const q3 = await w.chatLog(lead, Q), q4 = await w.chatLog(worker, Q);
  const s1 = await w.chatLog(you(laptop), { type: "stop", target: q3.hash });
  assertEquals(w.chat.asks.get(q3.hash)?.end, { how: "stopped", seq: s1.seq });
  assertEquals(w.chat.asks.get(q4.hash)?.end, undefined);
  await w.chatLog(you(laptop), { type: "stop", target: "lead" });
  assertEquals(w.chat.asks.get(q4.hash)?.end, undefined);
  const s2 = await w.chatLog(you(laptop), { type: "stop", target: "lead/tests" });
  assertEquals(w.chat.asks.get(q4.hash)?.end, { how: "stopped", seq: s2.seq });
  // (a stop of what is over changes nothing)
  await w.chatLog(you(laptop), { type: "stop", target: q3.hash });
  assertEquals(w.chat.asks.get(q3.hash)?.end, { how: "stopped", seq: s1.seq });
  // an agent has one thing open at a time: its newest. A secret it asks for replaces its question, and the other way
  const q5 = await w.chatLog(lead, Q);
  const s = await w.chatLog(lead, { type: "secret", name: "LOGIN_CODE", purpose: "the code the login asks for" });
  assertEquals(w.chat.asks.get(q5.hash)?.end, { how: "replaced", seq: s.seq });
  assertEquals(w.chat.open("lead"), s.hash);
  const q6 = await w.chatLog(lead, Q);
  assertEquals(w.chat.asks.get(s.hash)?.end, { how: "replaced", seq: q6.seq });
  assertEquals(w.chat.open("lead"), q6.hash);
});

Deno.test("asks: a secret is asked for by name and purpose, bound to a host with all that takes or to none; no entry holds a value", async () => {
  const w = await world();
  const ask = (b: Record<string, unknown>) => w.chatLog(lead, { type: "secret", ...b } as Body, null, JSON.stringify({ type: "secret", ...b }));
  const base = { name: "GITHUB_TOKEN", purpose: "to push the branch" };
  for (const name of ["", "token", "1TOKEN", "GITHUB-TOKEN", "A".repeat(65), "TOKEN ", 7]) await assertRejects(() => ask({ ...base, name }), "capital letters");
  await assertRejects(() => ask({ ...base, purpose: "" }), "empty or too long");
  await assertRejects(() => ask({ ...base, purpose: "x".repeat(501) }), "empty or too long");
  await assertRejects(() => ask({ ...base, purpose: "two\nlines" }), "one line");
  // not bound: nothing says how it is sent anywhere
  for (const more of [{ auth: "bearer" }, { prefix: "/a/" }, { user: "x" }, { header: "X-Key" }]) await assertRejects(() => ask({ ...base, ...more }), "only a secret that is bound");
  // bound: a host by its name, in lower case, and how it is sent there
  const bound = { ...base, host: "api.github.com", auth: "bearer" };
  for (const host of ["github", "GitHub.com", "10.0.0.1", "api.github.com.", "-a.example.org", "a..example.org", "exa_mple.org", "example.org:8443", "example.org/x", `${"a".repeat(64)}.org`]) {
    await assertRejects(() => ask({ ...base, host, auth: "bearer" }), "bound to a host by its name");
  }
  await assertRejects(() => ask({ ...base, host: "api.github.com" }), "bearer, basic or header");
  await assertRejects(() => ask({ ...base, host: "api.github.com", auth: "digest" }), "bearer, basic or header");
  for (const prefix of ["/", "a/", "/a", "//", "/a//b/", "/../", "/a/./b/", "/a b/", "/%2e%2e/", `/${"a/".repeat(17)}`, `/${"a".repeat(200)}/`]) {
    await assertRejects(() => ask({ ...base, host: "api.github.com", prefix, auth: "bearer" }), "begins and ends with /");
  }
  await assertRejects(() => ask({ ...bound, user: "x-access-token" }), "basic takes a user's name");
  await assertRejects(() => ask({ ...base, host: "github.com", auth: "basic" }), "basic takes a user's name");
  await assertRejects(() => ask({ ...base, host: "github.com", auth: "basic", user: "a:b" }), "basic takes a user's name");
  await assertRejects(() => ask({ ...base, host: "github.com", auth: "header" }), "header takes a header's name");
  await assertRejects(() => ask({ ...bound, header: "X-Key" }), "header takes a header's name");
  for (const header of ["Host", "content-length", "Transfer-Encoding", "CONNECTION", "X Key", "X:Key", "1X"]) {
    await assertRejects(() => ask({ ...base, host: "github.com", auth: "header", header }), "header takes a header's name");
  }
  // (one spelling: the fields in their order)
  await assertRejects(() => ask({ purpose: base.purpose, name: base.name }), "fields are not the ones");
  await assertRejects(() => ask({ ...base, value: "hunter2" }), "fields are not the ones");
  assertEquals(w.chat.asks.size, 0);
  const plain = await ask(base);
  assertEquals(w.chat.asks.get(plain.hash)?.secret, { name: "GITHUB_TOKEN", purpose: "to push the branch" } as never);
  const git = await ask({ ...base, host: "github.com", prefix: "/acme/", auth: "basic", user: "x-access-token" });
  assertEquals(w.chat.asks.get(git.hash)?.secret?.prefix, "/acme/");
  const api = await ask({ ...base, name: "API_KEY", host: "api.example.org", auth: "header", header: "X-Api-Key" });
  assertEquals(w.chat.asks.get(api.hash)?.secret?.header, "X-Api-Key");
});

Deno.test("asks: that a secret is kept is the box's word, once, and its last word: also for one the person's words had closed", async () => {
  const w = await world(), laptop = await w.device("laptop");
  const s = await w.chatLog(lead, { type: "secret", name: "GITHUB_TOKEN", purpose: "to push the branch" });
  const kept = { type: "kept", secret: s.hash, device: laptop.id } as Body;
  for (const by of [lead, you(laptop)]) await assertRejects(() => w.chatLog(by, kept), "the box's to say");
  await assertRejects(() => w.chatLog({ kind: "box" }, { type: "kept", secret: w.roster.head, device: laptop.id }), "kept without a secret");
  await assertRejects(() => w.chatLog({ kind: "box" }, { type: "kept", secret: s.hash, device: "laptop" }), "bad device");
  // (a question is no secret)
  const q = await w.chatLog(lead, Q);
  await assertRejects(() => w.chatLog({ kind: "box" }, { type: "kept", secret: q.hash, device: laptop.id }), "kept without a secret");
  // the question replaced the secret that was asked for; the person's words closed the question. The door kept the
  // secret all the same (it was sealed while its card was open): that is said, and is how the secret stands
  await w.chatLog(you(laptop), { type: "say", text: "there you go" });
  assertEquals(w.chat.asks.get(s.hash)?.end?.how, "replaced");
  const k = await w.chatLog({ kind: "box" }, kept);
  assertEquals(w.chat.asks.get(s.hash)?.end, { how: "kept", seq: k.seq, device: laptop.id });
  await assertRejects(() => w.chatLog({ kind: "box" }, kept), "a second time");
  // an answer is for a question: a secret is not answered by picking
  const again = await w.chatLog(lead, { type: "secret", name: "GITHUB_TOKEN", purpose: "the old one ran out" });
  await assertRejects(() => w.chatLog(you(laptop), { type: "answer", question: again.hash, picked: [[0]] }), "no such question");
  // kept while it is open: it is no longer what its agent has open
  await w.chatLog({ kind: "box" }, { type: "kept", secret: again.hash, device: laptop.id });
  assertEquals(w.chat.open("lead"), undefined);
  // nothing here carries a signature, and none may: only the door's own entries do
  await assertRejects(() => w.chatLog({ kind: "box" }, { type: "kept", secret: s.hash, device: laptop.id }, "A".repeat(6980)), "only the door's own entries carry a signature");
  assert([...w.chat.asks.values()].every((a) => !JSON.stringify(a).includes("value")));
});
