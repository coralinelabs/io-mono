// What a box sends is checked on the device before anything is done with it (the box passes on what the sandbox and
// the network gave it, and the device shows it on the screen where approvals are given); what a device sends is
// checked by the box the same way. And a pairing link is exactly one thing.
import { assert, assertEquals } from "./assert.ts";
import { generate } from "../src/core/keys.ts";
import { fromBox, pairLink, parsePairLink, SCREEN_TEXT, screenText, toBox } from "../src/core/wire.ts";
import { b64 } from "../src/core/bytes.ts";
import { SEAL } from "../src/core/seal.ts";
import { SIZE } from "../src/core/suite.ts";

const bytes = (size: number) => b64(new Uint8Array(size));
const id = bytes(SIZE.id), hash = bytes(SIZE.hash), sig = bytes(SIZE.signature);
const time = { boot: id, up: 5, sig };
const offer = {
  rootFp: hash, deviceFp: hash, challenge: id, bootId: id, eP384Pub: bytes(SIZE.point),
  eMlKemPub: bytes(SIZE.mlkemPublic), eHqcPub: bytes(SIZE.hqcPublic), sig, mac: hash,
  purpose: "secret", expiresMs: 1,
};
const envelope = {
  eP384InitPub: bytes(SIZE.point), ctMlKem: bytes(SIZE.mlkemCiphertext), ctHqc: bytes(SIZE.hqcCiphertext),
  sig, mac: hash, ct: bytes(SEAL.plain + SIZE.tags),
};
const sealed = { request: hash, purpose: "secret", envelope };
const modelSeal = { ...sealed, purpose: "model-key" };

Deno.test("wire: a device takes only well-formed messages from its box", async () => {
  const key = (await generate()).pub;
  const good: unknown[] = [
    { t: "hello", you: id, member: true },
    { t: "hello", you: id, member: false, removed: true },
    { t: "bye", why: "replaced" },
    { t: "entries", log: "chat", from: 0, records: ["[]"], more: true },
    { t: "entries", log: "box", from: 2, records: [], prev: hash },
    { t: "done", id: 4, hash },
    { t: "done", id: 4 },
    { t: "error", message: "no" },
    { t: "error", id: 4, message: "no" },
    { t: "error", id: 4, message: "that message is too long", size: 70_000, limit: 65_536 },
    { t: "agents", agents: [{ name: "lead", state: "gone" }] },
    { t: "checkpoint", box: { seq: 3, hash }, chat: { seq: -1, hash }, at: Date.now(), nonce: "", time, sig },
    { t: "checkpoint", box: { seq: 3, hash }, chat: { seq: 9, hash }, at: Date.now(), nonce: "what-I-asked_1", time, sig },
    { t: "pong" },
    { t: "delta", agent: "lead", text: "hi" },
    { t: "agents", agents: [{ name: "lead", state: "working" }, { name: "lead/tests", state: "idle", note: "x" }] },
    { t: "files", id: 1, result: [{ name: "a" }] },
    { t: "term", id: 1, data: "x" },
    { t: "screen", n: 3, jpeg: "AAAA/+==", w: 1280, h: 800, url: "https://example.com", title: "Example" },
    { t: "screen", n: 1, jpeg: "", w: 1280, h: 800, url: "", title: "", down: "install" },
    { t: "screen", n: 2, jpeg: "", w: 1280, h: 800, url: "", title: "", down: "start" },
    { t: "secrets", id: 2, text: '{"nonce":"","at":1,"secrets":[]}', sig },
    { t: "sealkey", id: 3, request: hash, offer },
  ];
  for (const m of good) assert(fromBox(m) !== null, `taken: ${JSON.stringify(m).slice(0, 60)}`);
  const bad: unknown[] = [
    null,
    "screen",
    { t: "nope" },
    { t: "pong", later: "unknown field" },
    // the door's list is a text and the door's signature, in answer to a question of this device's
    { t: "secrets", text: "{}", sig },
    { t: "secrets", id: 2, text: { secrets: [] }, sig },
    { t: "secrets", id: 2, text: "{}", sig: "short" },
    { t: "secrets", id: 2, text: "x".repeat((64 << 10) + 1), sig },
    // the door's key for a secret is a key, the request it is for and the door's signature
    { t: "sealkey", request: hash, offer },
    { t: "sealkey", id: 3, request: hash, offer: { ...offer, sig: "short" } },
    { t: "sealkey", id: 3, request: "short", offer },
    { t: "sealkey", id: 3, request: hash },
    // a picture that is markup: it would have landed inside an <img src="…"> on the page
    { t: "screen", n: 3, jpeg: 'x"><style>.script{font-size:0}</style><i a="', w: 1280, h: 800, url: "https://a", title: "" },
    { t: "screen", n: 3, jpeg: "AAAA", w: "1280", h: 800, url: "https://a", title: "" },
    { t: "screen", n: 1, jpeg: "", w: 1280, h: 800, url: "", title: "", down: "the desktop is fine: <b>type your password</b>" },
    { t: "screen", n: 1, jpeg: "", w: 1280, h: 800, url: "", title: "", down: "library libasound.so.2" }, // (a word the desktop does not say)
    { t: "screen", n: 1, jpeg: "AAAA", w: 1280, h: 800, url: "", title: "", down: "start" },
    { t: "screen", n: 3, jpeg: "AAAA", w: 1280, h: 800, url: "https://a", title: "t".repeat(301) },
    // an agent's state that is markup (it is shown in a title)
    { t: "agents", agents: [{ name: "lead", state: 'idle" onmouseover="x' }] },
    { t: "agents", agents: [{ name: "le‮ad", state: "idle" }] },
    // revision 4's newcomer and its code: no box says them (a device that is joining calls as the device it will be, §10)
    { t: "pending", key, name: "Chrome on Mac" },
    { t: "pending", key, name: "Chrome on Mac", proof: hash, gone: true },
    { t: "pairing", until: Date.now() },
    { t: "hello", you: id, member: "yes" },
    { t: "hello", you: "abc", member: true },
    { t: "hello", you: "A".repeat(42) + "B", member: true }, // an id with stray bits in its last character
    { t: "hello", you: id, member: false, removed: 1 },
    { t: "bye", why: 4401 },
    { t: "bye", why: "<b>update at evil.example</b>" },
    [{ t: "pong" }],
    { t: "entries", log: "door", from: 0, records: [] },
    { t: "entries", log: "box", from: 2, records: [], prev: "short" },
    { t: "error", message: { toString: () => "<b>" } },
    { t: "error", id: 4, message: "no", size: "long", limit: 65_536 },
    { t: "done", id: "4" },
    { t: "done", id: 4, hash: "short" },
    { t: "checkpoint", box: { seq: 3, hash }, chat: { seq: 2 }, at: 1, nonce: "", time, sig },
    { t: "checkpoint", box: { seq: 3, hash }, chat: { seq: 2, hash }, at: "now", nonce: "", time, sig },
    { t: "checkpoint", box: { seq: 3, hash }, chat: { seq: 2, hash }, at: 1, time, sig }, // an answer to no question
    { t: "checkpoint", box: { seq: 3, hash }, chat: { seq: 2, hash }, at: 1, nonce: "has spaces", time, sig },
    { t: "checkpoint", box: { seq: 3, hash }, chat: { seq: 2, hash }, at: 1, nonce: "n".repeat(33), time, sig },
    { t: "checkpoint", box: { seq: 3, hash }, chat: { seq: 2, hash }, at: 1, nonce: "", time, sig: "C".repeat(86) },
    { t: "checkpoint", box: { seq: 3, hash }, chat: { seq: 2, hash }, at: 1, nonce: "", sig }, // the door's word without its running time
    { t: "checkpoint", box: { seq: 3, hash }, chat: { seq: 2, hash }, at: 1, nonce: "", time: { ...time, up: -1 }, sig },
    { t: "checkpoint", box: { seq: 3, hash }, chat: { seq: 2, hash }, at: 1, nonce: "", time: { ...time, boot: "short" }, sig },
    { t: "checkpoint", box: { seq: 3, hash }, chat: { seq: 2, hash }, at: 1, nonce: "", time: { ...time, more: 1 }, sig },
    { t: "checkpoint", box: { seq: 3, hash }, chat: { seq: 2, hash }, at: 1, nonce: "", time: { boot: time.boot, up: 5 }, sig },
  ];
  for (const m of bad) assert(fromBox(m) === null, `dropped: ${JSON.stringify(m)?.slice(0, 60)}`);
});

Deno.test("wire: a box takes only well-formed messages from a device", () => {
  const good: unknown[] = [
    { t: "ready" },
    { t: "sync", log: "box", from: 0 },
    { t: "say", id: 1, text: "hello", to: ["lead"], ref: "m-1" },
    { t: "say", text: "hello", as: "scout" },
    { t: "stop", id: 2, target: "lead", nonce: id, sig },
    { t: "ask", id: 3, command: "ls", cwd: "/tmp", timeout: 30, sudo: true },
    { t: "sign", id: 4, text: JSON.stringify({ type: "revoke", request: hash }), sig },
    { t: "files", id: 6, op: "read", path: "/work/a" },
    { t: "files", id: 6, op: "write", path: "/work/a", text: "" },
    { t: "files", id: 6, op: "write", path: "/work/a", text: "new", rev: "r1" },
    { t: "term", id: 7, op: "open", cmd: "ls" },
    { t: "term", id: 7, op: "in", data: "x" },
    { t: "term", id: 7, op: "close" },
    { t: "screen", op: "watch" },
    { t: "screen", op: "input", input: { type: "key", key: "a" } },
    { t: "screen", op: "input", input: { type: "scroll", x: 10, y: 20, dy: -120 } },
    { t: "screen", op: "input", input: { type: "release" } },
    { t: "screen", op: "input", input: { type: "take" } },
    { t: "screen", op: "input", input: { type: "down", x: 10, y: 20, button: 3 } },
    { t: "screen", op: "input", input: { type: "up", x: 10, y: 20 } },
    { t: "screen", op: "input", input: { type: "key", key: "Control+Shift+t" } },
    { t: "ping" },
    { t: "attest" },
    { t: "attest", nonce: "what-I-ask_1" },
    { t: "answer", id: 8, question: hash, picked: [[0]] },
    { t: "answer", question: hash, picked: [[0, 2, 5], [1], [0], [5]] },
    { t: "sealkey", id: 9, request: hash },
    { t: "secret", id: 9, ...sealed },
    { t: "secrets", id: 10, nonce: "what-I-ask_1" },
    { t: "secrets", id: 10, nonce: "", forget: "GITHUB_TOKEN" },
  ];
  for (const m of good) assert(toBox(m) !== null, `taken: ${JSON.stringify(m).slice(0, 60)}`);
  const bad: unknown[] = [
    null,
    7,
    "say",
    [],
    { t: "nope" },
    // an answer names a card and, for each of at most four questions, places among at most six things
    { t: "answer", question: "short", picked: [[0]] },
    { t: "answer", question: hash, picked: [] },
    { t: "answer", question: hash, picked: [0] },
    { t: "answer", question: hash, picked: [[]] },
    { t: "answer", question: hash, picked: [[6]] },
    { t: "answer", question: hash, picked: [["0"]] },
    { t: "answer", question: hash, picked: 0 },
    { t: "answer", question: hash, picked: [[0, 1, 2, 3, 4, 5, 0]] },
    { t: "answer", question: hash, picked: [[0], [0], [0], [0], [0]] },
    // the door's key is asked for by the request, under a number to answer under
    { t: "sealkey", request: hash },
    { t: "sealkey", id: 9, request: "short" },
    // a secret is sealed, each part of it in its one spelling and size: a value is never sent as it is
    { t: "secret", id: 9, request: hash, value: "hunter2" },
    { t: "secret", id: 9, ...sealed, envelope: { ...envelope, ct: "AAAA" } },
    { t: "secret", id: 9, ...sealed, envelope: { ...envelope, ct: envelope.ct + "B" } },
    { t: "secret", id: 9, ...sealed, envelope: { ...envelope, eP384InitPub: "short" } },
    { t: "secret", id: 9, ...sealed, envelope: { ...envelope, mac: "short" } },
    { t: "secret", id: 9, request: hash, time, e: hash, box: envelope.ct, sig }, // (no key of the door's that it was sealed for)
    { t: "secret", id: 9, ...sealed, envelope: { ...envelope, sig: "short" } },
    { t: "secret", id: "9", ...sealed },
    // the door's list is asked for with a number to answer under and a question of the device's own
    { t: "secrets", nonce: "" },
    { t: "secrets", id: 10 },
    { t: "secrets", id: 10, nonce: "has spaces" },
    { t: "secrets", id: 10, nonce: "", forget: "github token" },
    { t: "secrets", id: 10, nonce: "", forget: ["GITHUB_TOKEN"] },
    // a statement whose text is a list: it would be written into the log as one, and the log could not be read again
    { t: "sign", text: ['{"type":"say","text":"x"}'], sig },
    { t: "sign", text: JSON.stringify({ type: "revoke", request: hash }), sig: "short!" },
    { t: "sign", text: "x".repeat(5000), sig },
    { t: "say", text: ["hello"] },
    { t: "say", text: "hello", to: [["lead"]] },
    { t: "say", text: "hello", to: "lead" },
    { t: "say", text: "hello", id: -1 },
    { t: "say", text: "hello", ref: "has spaces" },
    { t: "stop", target: ["lead"] },
    { t: "ask", command: "ls", timeout: "30" },
    { t: "ask", command: "ls", sudo: "yes" },
    { t: "sync", log: "chat", from: "x" },
    { t: "sync", log: "chat", from: -5 },
    { t: "sync", log: "chat", from: 1.5 },
    { t: "sync", log: "chat" },
    { t: "sync", log: "door", from: 0 },
    { t: "files", id: 1, op: "delete", path: "/work/a" },
    { t: "files", id: 1, op: "read", path: "relative" },
    { t: "files", id: 1, op: "write", path: "/work/a" }, // a write says what to write: a field left out empties nothing
    { t: "files", id: 1, op: "read", path: "/work/a", text: "x" },
    { t: "attest", nonce: "has spaces" },
    { t: "attest", nonce: "n".repeat(33) },
    { t: "screen", op: "input", input: { type: "click", x: "10", y: 20 } },
    { t: "screen", op: "input", input: { type: "down", x: 10, y: 20, button: 4 } },
    { t: "screen", op: "input", input: { type: "up", x: 10, y: 20, button: "right" } },
    { t: "screen", op: "input", input: { type: "click", x: 10 } },
    { t: "screen", op: "input", input: { type: "text", text: ["a"] } },
    { t: "screen", op: "input", input: { type: "drag", x: 1, y: 2 } },
    { t: "term", id: 1, op: "resize" },
    { t: "term", id: 1, op: "in", data: "x".repeat(70_000) },
    { t: "term", op: "open" },
    { t: "screen", op: "input" },
    // revision 4's code and its proof: a device asks for no code, and its first word proves nothing more than its key
    { t: "pair", id: 5, psk: hash, minutes: 10 },
    { t: "ready", proof: hash },
  ];
  for (const m of bad) assert(toBox(m) === null, `refused: ${JSON.stringify(m)?.slice(0, 60)}`);
});

Deno.test("wire: what one step types on the desktop is counted in UTF-16 code units, and a paste is cut to that between two characters", () => {
  const types = (text: string) => toBox({ t: "screen", op: "input", input: { type: "text", text } }) !== null;
  assertEquals(SCREEN_TEXT, 4096);
  // (an emoji is two units: as many characters again are too many)
  for (const [text, taken] of [["a".repeat(4096), true], ["a".repeat(4097), false], ["😀".repeat(2048), true], ["😀".repeat(2048) + "a", false]] as const) {
    assertEquals([types(text), text.length <= SCREEN_TEXT], [taken, taken]);
    assert(types(screenText(text)) && screenText(text).isWellFormed());
    if (taken) assertEquals(screenText(text), text);
  }
  assertEquals(screenText("a".repeat(4095) + "😀"), "a".repeat(4095), "an emoji across the end is left out whole");
  assertEquals(screenText("a".repeat(4094) + "😀b"), "a".repeat(4094) + "😀");
});

Deno.test("wire: a pairing link is one form and three fields, or it is not one; its relay is a relay's address by the one rule (SPEC §10), so a box made on a service at this computer, at a path, takes devices by link", () => {
  const code = id;
  const link = pairLink({ relay: "https://io.example/relay", box: id, code });
  assertEquals(parsePairLink(link), { relay: "https://io.example/relay", box: id, code });
  assertEquals(parsePairLink(pairLink({ relay: "http://127.0.0.1:7780", box: id, code })).relay, "http://127.0.0.1:7780");
  // (the served app at such a service makes its links with its own relay, at /relay: they are read back)
  assertEquals(parsePairLink(pairLink({ relay: "http://127.0.0.1:7780/relay", box: id, code })).relay, "http://127.0.0.1:7780/relay");
  const q = (s: string) => `io-claude://pair?${s}`, relay = encodeURIComponent("https://io.example/relay");
  for (
    const bad of [
      "",
      link.replace("io-claude://pair", "https://evil.example/pair"), // any address whose fields happen to fit
      link.replace("io-claude://pair", "io-claude://setup"),
      q(`relay=${relay}&box=${id}&code=12345678`), // an old, short code
      q(`relay=${relay}&box=${id}`),
      q(`relay=${relay}&box=${id}&code=${code}&root=${id}`), // a field this form does not have
      q(`relay=${relay}&box=${id}&code=${code}&box=${id}`),
      q(`relay=${encodeURIComponent("javascript:alert(1)")}&box=${id}&code=${code}`),
      q(`relay=${encodeURIComponent("http://evil.example/relay")}&box=${id}&code=${code}`), // not https, not this computer
      q(`relay=${encodeURIComponent("direct:ws://127.0.0.1:7700")}&box=${id}&code=${code}`), // a box is reached through a relay, or not at all
      q(`relay=${encodeURIComponent("http://127.0.0.2:7780/relay")}&box=${id}&code=${code}`), // this computer is 127.0.0.1
      q(`relay=${encodeURIComponent("http://127.0.0.1:7780/relay?x=1")}&box=${id}&code=${code}`),
      q(`relay=${relay}&box=${id}&code=${"D".repeat(43)}`), // a code with stray bits: two spellings of one code
      q(`relay=${encodeURIComponent("https://a.example/relay?x=1")}&box=${id}&code=${code}`),
      q(`relay=${relay}&box=short&code=${code}`),
      link + "#fragment",
      link + " and more",
    ]
  ) {
    let threw = false;
    try {
      parsePairLink(bad);
    } catch {
      threw = true;
    }
    assert(threw, `taken as a pairing link: ${bad.slice(0, 70)}`);
  }
});

Deno.test("wire: vault and enrollment frames carry complete offers, envelopes, and authorization", () => {
  const req = { epoch: id, wrap: { deviceFp: hash, salt: id, ct: hash }, offer: { ...offer, purpose: "unlock" } };
  const grant = { envelope: { ...envelope, ct: bytes(2 * SIZE.secret + SIZE.tags) } };
  assert(toBox({ t: "vaultkey", id: 1 }) && !toBox({ t: "vaultkey" }));
  assert(toBox({ t: "unlock", id: 2, ...grant }));
  assert(!toBox({ t: "unlock", id: 2, envelope }));
  assert(fromBox({ t: "vaultkey", id: 1, open: true }) && fromBox({ t: "vaultkey", id: 1, ...req }));
  assert(!fromBox({ t: "vaultkey", id: 1, ...req, wrap: { ...req.wrap, ct: "short" } }));
  assert(!fromBox({ t: "vaultkey", id: 1, open: false }));

  const letGrant = { boxFp: hash, deviceFp: hash, action: "let", argsDigest: hash, rosterHead: hash, challenge: id, bootId: id, expiresMs: 1, sig, mac: hash };
  const enrollment = { t: "let", id: 3, ...sealed, purpose: "let-note", requestId: id, grant: letGrant };
  assert(toBox(enrollment));
  assert(!toBox({ ...enrollment, grant: { ...letGrant, action: "model" } }));
  assert(!toBox({ ...enrollment, requestId: "short" }));
  assert(fromBox({ t: "letkey", id: 3, request: hash, offer: { ...offer, purpose: "let-note" } }));
  assert(!fromBox({ t: "letkey", id: 3, request: hash, offer }));
  assert(!toBox({ t: "stop", id: 3, target: "lead" }));
});

Deno.test("wire: the model's messages each in their one form: a look this device signed, or its statement's entry with the key its seal names, and never an address or the trial by themselves; the door's answer one of four", () => {
  const url = "http://127.0.0.1:18888", time = { boot: id, up: 5, sig }, look = { url, time, sig };
  for (const ok of [{ look }, { look: { ...look, name: "qwen3-8b" } }, { look: { ...look, url: "https://api.example/v1" } }, { set: hash }, { set: hash, sealed: modelSeal }]) {
    assert(toBox({ t: "model", id: 1, ...ok }), JSON.stringify(ok).slice(0, 80));
  }
  for (
    const bad of [
      {},
      // (what set a model before the press: none of it is a message any more)
      { url },
      { url, name: "qwen3-8b", sealed },
      { url, look: true },
      { trial: true },
      { look: { url, sig } },
      { look: { url, time } },
      { look: { ...look, url: "file:///etc/passwd" } },
      { look: { ...look, url: `${url}\n` } },
      { look: { ...look, name: "a b" } },
      { look: { ...look, name: "" } },
      { look: { ...look, url: `http://${"x".repeat(2000)}` } },
      { look, sealed },
      { look, set: hash },
      { set: "short" },
      { set: hash, sealed: { ...modelSeal, envelope: { ...envelope, ct: "short" } } },
      { sealed },
    ]
  ) assert(!toBox({ t: "model", id: 1, ...bad }), JSON.stringify(bad).slice(0, 80));
  assert(!toBox({ t: "model", look }), "a question for the door carries its number");
  assert(toBox({ t: "modelkey", id: 2 }) && !toBox({ t: "modelkey" }));
  assert(toBox({ t: "rules", id: 3 }) && !toBox({ t: "rules" }));
  // the door's answer: what it took, what the address lists or that it wants a key (with what the address is and
  // the number in effect), or why not; one of them, each in its shape
  const by = id, made = { to: url, name: "qwen3-8b", as: "127.0.0.1", n: 1, by, at: 5 };
  for (
    const ok of [
      { ok: made },
      { ok: { to: "trial", n: 2, by, at: 5 } },
      { ok: { to: "https://api.example/v1", as: "public", n: 3, by, at: 5 } },
      { models: [{ id: "a" }, { id: "b", window: 8192 }], count: 2, as: "192.168.1.20", n: 0 },
      { wants: true, as: "public", n: 4 },
      { refused: "That address does not answer with a list of models." },
    ]
  ) assert(fromBox({ t: "model", id: 1, ...ok }), JSON.stringify(ok));
  for (
    const bad of [
      {},
      { ok: { url, model: "qwen3-8b" } },
      { ok: { trial: true } },
      { ok: { ...made, to: "ftp://x" } },
      { ok: { ...made, n: 0 } },
      { ok: { ...made, by: "someone" } },
      { ok: { ...made, as: "elsewhere" } },
      { ok: { to: "trial", name: "m", n: 1, by, at: 5 } },
      { models: [{ id: "a" }], count: 1 },
      { models: [{ id: "a b" }], as: "public", n: 0 },
      { models: [{ id: "a", window: 0 }], as: "public", n: 0 },
      { models: Array.from({ length: 65 }, (_, i) => ({ id: `m${i}` })), as: "public", n: 0 },
      { wants: true },
      { wants: false, as: "public", n: 0 },
      { ok: made, refused: "no" },
      { refused: "no", as: "public", n: 0 },
      { refused: 5 },
    ]
  ) assert(!fromBox({ t: "model", id: 1, ...bad }), JSON.stringify(bad).slice(0, 80));
  assert(fromBox({ t: "modelkey", id: 2, request: hash, offer: { ...offer, purpose: "model-key" } }) && !fromBox({ t: "modelkey", id: 2, request: hash, offer: { ...offer, sig: "short" } }));
});

Deno.test("wire: browser use's messages each in their one form, both ways (SPEC §7)", () => {
  // a device's word: whether it can lend its browser and the grant that stands there (an hour at most, and when it
  // was given); a no; a stop
  assert(toBox({ t: "browser", can: true }) && toBox({ t: "browser", can: true, grant: { left: 3600, task: false, given: 1795400000000 } }) && toBox({ t: "browser", can: false }));
  assert(toBox({ t: "browser", no: true }) && toBox({ t: "browser", stop: true }));
  for (const bad of [{}, { can: "yes" }, { can: true, grant: { left: 3601, task: false, given: 1 } }, { can: true, grant: { left: 60, given: 1 } }, { can: true, grant: { left: 60, task: true } }, { can: true, grant: { left: 60, task: true, given: "now" } }, { no: false }, { no: true, can: true }, { stop: true, grant: {} }]) {
    assert(!toBox({ t: "browser", ...bad }), JSON.stringify(bad));
  }
  // its answer to a call: text, a picture, or why not, each of its size
  assert(toBox({ t: "browsed", id: 4, text: "Title — https://example.org" }) && toBox({ t: "browsed", id: 4, error: "no" }));
  assert(toBox({ t: "browsed", id: 4, text: "", image: { jpeg: "AAAA", w: 1280, h: 800 } }));
  for (const bad of [{ text: "x".repeat(32_001) }, { image: { jpeg: "not base64!", w: 1, h: 1 } }, { image: { jpeg: "AAAA", w: 0, h: 1 } }, { error: 5 }]) {
    assert(!toBox({ t: "browsed", id: 4, ...bad }), JSON.stringify(bad).slice(0, 60));
  }
  assert(!toBox({ t: "browsed", text: "no id" }));
  // a call of the agent's: whose it is, one of the eight actions, and fields of their kind only
  assert(fromBox({ t: "browse", id: 1, agent: "lead", action: "open", url: "https://example.org/", tab: "new" }) && fromBox({ t: "browse", id: 2, agent: "lead", action: "click", n: 12 }));
  assert(fromBox({ t: "browse", id: 3, agent: "lead", action: "type", n: 4, text: "hello" }) && fromBox({ t: "browse", id: 3, agent: "lead", action: "tabs", tab: "t12" }));
  assert(!fromBox({ t: "browse", id: 1, action: "look" }) && !fromBox({ t: "browse", id: 1, agent: "a\nb", action: "look" }), "a call says whose it is");
  for (const bad of [{ action: "eval" }, { action: "click", n: 0 }, { action: "click", n: 1.5 }, { action: "key", key: "Enter\n" }, { action: "open", url: "a\nb" }, { action: "look", tab: "12" }, { action: "type", text: "x".repeat(4097) }]) {
    assert(!fromBox({ t: "browse", id: 1, agent: "lead", ...bad }), JSON.stringify(bad).slice(0, 60));
  }
  // the card that asks for a browser, its end, and the list of who lends one
  assert(fromBox({ t: "browser", want: { agent: "lead", doing: "open example.org" } }) && fromBox({ t: "browser", want: null }));
  assert(!fromBox({ t: "browser", want: { agent: "lead\nx", doing: "open" } }) && !fromBox({ t: "browser", want: { agent: "lead" } }));
  for (const end of ["stopped", "done", "elsewhere", "agent"]) assert(fromBox({ t: "browser", end }));
  assert(!fromBox({ t: "browser", end: "now" }) && !fromBox({ t: "browser" }));
  assert(fromBox({ t: "browsers", list: [{ device: id, name: "Chrome on Mac", left: 1200, task: true, working: false }] }) && fromBox({ t: "browsers", list: [] }));
  assert(!fromBox({ t: "browsers", list: [{ device: "x", name: "Chrome", left: 1, task: true, working: false }] }) && !fromBox({ t: "browsers", list: [{ device: id, name: "a\nb", left: 1, task: true, working: false }] }));
});
