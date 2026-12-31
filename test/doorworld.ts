// A box's two logs on disk as the daemon writes them, and a door that reads them: for the door's own tests. The
// "daemon" here is these few lines: it appends what the folds accept, and can be made to misbehave by hand.
import { signGrant } from "../src/core/door_auth.ts";
import { encodeLetNote, derivePairKeys } from "../src/core/note.ts";
import { seal, sealHash } from "../src/core/seal.ts";
import { encodeSignedGrant, grantArgs, letRequest } from "../src/core/wire.ts";
import { b64, hex, random, unb64, utf8 } from "../src/core/bytes.ts";
import { replaceFile } from "../src/exec/state.ts";
import { admission, doorKey, setDoorKey } from "./boxworld.ts";
import { Journal } from "../src/box/journal.ts";
import { fpOf, generate, type Identity, idOf, type Public, publicBytes, sign } from "../src/core/keys.ts";
import { type Author, type Body, Chat, type Entry, makeEntry, Roster, signRunning, spell, statement } from "../src/core/log.ts";
import { bootMark, clock, Door, type Mark, type RootPermit, type Signed } from "../src/exec/door.ts";

// The tests' computer has been up a day longer than it has: a yes "signed an hour ago" names a running time from an
// hour ago, which a computer that was only just started could not have given.
const up = clock.up;
clock.up = () => up() + 24 * 3_600_000;
import { computer, genesisOf, lead, newBox, you } from "./world.ts";

export const said = (s: Signed) => JSON.parse(s.text) as Extract<Body, { type: "result" }>;

export async function doorWorld(dir?: string, others: Identity[] = []) {
  dir ??= await Deno.makeTempDir();
  const box = await newBox(), laptop = await generate();
  const roster = await Roster.create(box.id), chat = await Chat.create(box.id);
  const files = { box: await Journal.open(`${dir}/box.log`), chat: await Journal.open(`${dir}/chat.log`) };
  const decisions = new Map<string, string>();
  const put = async (log: "box" | "chat", by: Author, text: string, sig: string | null = null): Promise<Entry> => {
    const fold = log === "box" ? roster : chat;
    const e = await makeEntry(fold.head, fold.seq + 1, by, text, sig);
    if (log === "box") await roster.apply(e);
    else await chat.apply(e, roster);
    if (log === "box" && e.body.type === "decide") decisions.set(e.body.request, e.hash);
    await files[log].append(e.raw);
    return e;
  };
  await put("box", { kind: "box" }, spell(genesisOf(box.pub)));
  const doors: Door[] = [];
  const authorize = async (by: Identity, s: { text: string; sig: string }, action: "decide.allow" | "device.add") => {
    if (by.id === box.id) return;
    for (const d of doors) {
      const authority = d.authority;
      if (!authority) continue;
      const challenge = await authority.issue(roster, by.id, action);
      const grant = await signGrant(by.party, doorKey(by), {
        action: challenge.action, boxFp: box.root.party.fp, argsDigest: await grantArgs(action, utf8.encode(s.text)),
        rosterHead: unb64(roster.after), challenge: unb64(challenge.challenge), bootId: unb64(challenge.bootId), expiresMs: challenge.expiresMs,
      });
      await authority.authorize(roster, by.id, s.text, s.sig, encodeSignedGrant(grant));
    }
  };
  const stageAdd = async (by: Identity, key: Public, label: string): Promise<string | undefined> => {
    if (!doors.length || by.id === box.id) return undefined;
    const requestId = random(32), token = random(32), reqText = b64(requestId);
    const note = encodeLetNote({ target: hex(box.root.party.id), requestId, token, expires: Date.now() + 60_000, label, public: publicBytes(key) });
    const req = await letRequest(reqText);
    for (const d of doors) {
      const authority = d.authority;
      if (!authority) continue;
      const offer = await authority.offer(roster, by.id, req, "let-note");
      const sealed = await seal(by, offer, note, { root: box.root.pub, doorKeyD: doorKey(by), purpose: "let-note" });
      const ch = await authority.issue(roster, by.id, "let");
      const grant = await signGrant(by.party, doorKey(by), {
        action: "let", boxFp: box.root.party.fp, argsDigest: await grantArgs("let", requestId, unb64(await sealHash(sealed))),
        rosterHead: unb64(roster.after), challenge: unb64(ch.challenge), bootId: unb64(ch.bootId), expiresMs: ch.expiresMs,
      });
      await authority.let(roster, by.id, reqText, sealed, encodeSignedGrant(grant));
    }
    const derived = await derivePairKeys(token, box.root.party.fp, unb64(await fpOf(key)), requestId);
    setDoorKey(await idOf(key), derived.door);
    return reqText;
  };
  const state = async (by: Identity, body: Body) => {
    let actual = body;
    const action = body.type === "decide" && body.run ? "decide.allow" : body.type === "device.add" ? "device.add" : undefined;
    if (body.type === "device.add" && by.id !== box.id && door?.authority) {
      try {
        const requestId = await stageAdd(by, body.key, body.name);
        if (requestId) actual = { ...body, requestId };
      } catch { /* test may intentionally exercise an unenrolled device */ }
    }
    const s = await statement(by, box.id, actual);
    if (action && by.id !== box.id && door?.authority) {
      try {
        await authorize(by, s, action);
      } catch { /* test may intentionally append an unauthorized statement */ }
    }
    return await put("box", by.id === box.id ? computer : you(by), s.text, s.sig);
  };
  await state(box.root, { type: "device.add", key: laptop.pub, name: "laptop", after: roster.after });
  const broken: Error[] = [];
  const permit = async (request: string, grant?: string): Promise<RootPermit> => {
    const decision = decisions.get(grant ?? request);
    if (!decision) throw new Error(`no recorded decision for ${grant ?? request}`);
    const boot = await bootMark(await clock.boot()), until = clock.up() + 60_000;
    const body = { request, decision, boot, until };
    const sig = await sign(box.root, "helper permit", utf8.encode(`${box.id}\n${body.request}\n${body.decision}\n${body.boot}\n${body.until}`));
    return { ...body, sig };
  };
  const open = async (own = "door", o: { asRoot?: boolean; trusted?: Public[]; helper?: string[] | string | (() => Promise<string[] | string>); pinned?: Mark; permit?: RootPermit; chatEncrypted?: () => boolean } = {}) => {
    if (own !== "door" && !o.asRoot) {
      await Deno.mkdir(`${dir}/${own}`, { recursive: true });
      const path = `${dir}/${own}/intents.json`;
      try {
        await Deno.stat(path);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
        await Deno.copyFile(`${dir}/door/intents.json`, path);
      }
    }
    const opened = await Door.open({
      logs: dir!,
      own: `${dir}/${own}`,
      boxId: box.id,
      root: box.root.pub,
      key: o.asRoot ? undefined : box.root,
      asRoot: o.asRoot,
      trusted: o.trusted,
      pinned: o.pinned,
      permit: o.permit,
      chatEncrypted: o.chatEncrypted,
      helper: o.helper === undefined ? undefined : typeof o.helper === "function" ? o.helper : () => Promise.resolve(o.helper as string[] | string),
      broken: (e) => broken.push(e),
    });
    if (!o.asRoot) doors.push(opened);
    return opened;
  };
  await provisionDoor(`${dir}/door`, box.root, laptop, ...others);
  const door = await open();
  const ask = (command: string, more: { timeout?: number; sudo?: true } = {}) => put("chat", lead, spell({ type: "request", command, ...more }));
  /**
   * The door's running time as a device signing at `at` had it: what the door (the computer's key) said in this
   * start of the computer, when it had been up that much less (or, for a yes dated ahead, more) than now.
   */
  const time = (at = Date.now()) => signRunning(box.root, box.id, b64(door.bootId), clock.up() + (at - Date.now()));
  const decide = async (hash: string, run: boolean, by = laptop, at = Date.now()) => state(by, { type: "decide", request: hash, run, at, time: await time(at) });
  /** A yes that opens a window for what is asked after the last request so far. */
  const grant = async (hash: string, level: "you" | "sudo", minutes: number, by = laptop, at = Date.now()) => {
    const last = [...chat.requests.values()].at(-1)!.hash;
    return state(by, { type: "decide", request: hash, run: true, at, time: await time(at), grant: { level, until: at + minutes * 60_000, after: last, list: roster.after } });
  };
  /** Stores what the door signed the way the daemon does: its text and signature, as they are. */
  const record = (s: Signed) => put("chat", { kind: "box" }, s.text, s.sig);
  /** Runs a request to its end: the door's signed start, and its signed result as whoever follows the door is told it. */
  const run = async (hash: string, d = door): Promise<{ started: Signed; result: Signed }> => {
    let off = () => {};
    const ended = new Promise<Signed>((resolve) => {
      off = d.follow((s) => {
        const b = JSON.parse(s.text);
        if (b.type === "result" && b.request === hash) resolve(s);
      });
    });
    try {
      const begun = await d.run(hash);
      if ("declined" in begun) throw new Error(`declined: ${JSON.parse(begun.declined.text).why}`);
      return { started: begun.started, result: await ended };
    } finally {
      off();
    }
  };
  /** The daemon stops (its files can then be rewritten by hand). */
  const close = () => (files.box.close(), files.chat.close());
  return { dir, box, laptop, roster, chat, door, broken, open, put, state, authorize, permit, ask, time, decide, grant, record, run, close };
}

/** The daemon's files, rewritten by hand: what a daemon that has gone bad can do to them. */
export async function rewrite(path: string, change: (records: string[]) => string[] | Promise<string[]>): Promise<void> {
  const j = await Journal.open(path);
  const records = [...j.records];
  j.close();
  await Deno.remove(path);
  const again = await Journal.open(path);
  for (const r of await change(records)) await again.append(r);
  again.close();
}


export { doorKey };

export async function provisionDoor(dir: string, root: Identity, ...members: Identity[]): Promise<void> {
  await Deno.mkdir(dir, { recursive: true });
  // (as a door of this start of the computer keeps them: each with the running time it runs out at, §6.2; one kept
  // without it has run out for a door that starts)
  const boot = await bootMark(await clock.boot()), up = clock.up(), now = Date.now();
  await replaceFile(`${dir}/intents.json`, {
    journal: "", proofs: {}, receipts: [],
    enrollments: members.map((me) => {
      const row = { ...admission(root.id, me), door: b64(doorKey(me)), by: root.id };
      return { ...row, running: { boot, end: up + row.expires - now } };
    }),
  });
}
