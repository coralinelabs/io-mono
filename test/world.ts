// A box's records without a box: the computer's own key, the daemon's key, the two folds, and how each kind of entry
// comes to be. The tests of the log's rules use it as it is; others take its keys and helpers.
import { b64, random, unb64 } from "../src/core/bytes.ts";
import { type Chain, type ChainKeeper, type ChannelContext, Held } from "../src/core/channel.ts";
import { SIZE } from "../src/core/suite.ts";
import { type BoxPublic, certify, generate, type Identity } from "../src/core/keys.ts";
import { type Author, type Body, Chat, type Entry, FIRST_RULES, makeEntry, Roster, signDoor, spell, statement } from "../src/core/log.ts";

export const you = (me: Identity): Author => ({ kind: "you", device: me.id });
export const computer: Author = { kind: "computer" };
export const lead: Author = { kind: "agent", name: "lead" };

/** A new box's public record and the keys behind it. */
export async function newBox(): Promise<{ root: Identity; daemon: Identity; pub: BoxPublic; id: string }> {
  const [root, daemon] = await Promise.all([generate({ extractable: true }), generate({ extractable: true })]);
  roots.set(root.id, root);
  return { root, daemon, pub: { root: root.pub, key: daemon.pub, cert: await certify(root, daemon.pub) }, id: root.id };
}

export const genesisOf = (pub: BoxPublic): Body => ({ type: "genesis", v: FIRST_RULES, root: pub.root, box: pub.key, cert: pub.cert });

export async function world(boxKeys = newBox(), deviceKey: () => Promise<Identity> = generate) {
  const box = await boxKeys;
  const roster = await Roster.create(box.id), chat = await Chat.create(box.id);
  const entries = { box: [] as Entry[], chat: [] as Entry[] }; // both logs as they stand
  /** A statement as it reached the box, already signed: the fold judges, then it is in. */
  const stored = async (by: Author, text: string, sig: string | null): Promise<Entry> => {
    const e = await makeEntry(roster.head, roster.seq + 1, by, text, sig);
    await roster.apply(e);
    entries.box.push(e);
    return e;
  };
  /** Appends to the box log the way the box does. `signer` signs it as a statement. */
  const boxLog = async (by: Author, body: Body, signer?: Identity, boxId = box.id): Promise<Entry> => {
    const s = signer ? await statement(signer, boxId, body) : { text: spell(body), sig: null };
    return await stored(by, s.text, s.sig);
  };
  /** One of the person's keys states something (the computer's own key as itself, a device as a device). */
  const state = (signer: Identity, body: Body) => boxLog(signer.id === box.id ? computer : you(signer), body, signer);
  /** `text`: the body as it is to be stored, when a test wants another spelling than the one. */
  const chatLog = async (by: Author, body: Body, sig: string | null = null, text = spell(body)): Promise<Entry> => {
    const e = await makeEntry(chat.head, chat.seq + 1, by, text, sig);
    await chat.apply(e, roster);
    entries.chat.push(e);
    return e;
  };
  /** The door's signed word about how a request ended, stored as the box stores it. */
  const result = async (r: Omit<Extract<Body, { type: "result" }>, "type" | "at"> & { at?: number }, key = box.root): Promise<Entry> => {
    const s = await signDoor(key, box.id, { type: "result", at: Date.now(), ...r });
    return await chatLog({ kind: "box" }, JSON.parse(s.text), s.sig, s.text);
  };
  /** The door's signed word that it runs a request now. */
  const start = async (request: string, grant?: string, key = box.root): Promise<Entry> => {
    const s = await signDoor(key, box.id, { type: "start", request, at: Date.now(), head: roster.head, grant });
    return await chatLog({ kind: "box" }, JSON.parse(s.text), s.sig, s.text);
  };
  /** The door's signed word that it would not run a request. */
  const declined = async (request: string, why: string, key = box.root): Promise<Entry> => {
    const s = await signDoor(key, box.id, { type: "declined", request, why, at: Date.now() });
    return await chatLog({ kind: "box" }, JSON.parse(s.text), s.sig, s.text);
  };
  /** A device the computer's own key (or `by`) lets in. */
  const device = async (name: string, by: Identity = box.root): Promise<Identity> => {
    const d = await deviceKey();
    await state(by, { type: "device.add", key: d.pub, name, after: roster.after });
    return d;
  };
  await boxLog({ kind: "box" }, genesisOf(box.pub));
  return { box, roster, chat, entries, stored, boxLog, state, chatLog, result, start, declined, device };
}

/** A running time of the right form, for a yes in a test where no door judges how old it is. */
export const TIME = { boot: "A".repeat(43), up: 0, sig: "A".repeat(6980) };

const roots = new Map<string, Identity>();
const contexts = new Map<string, ChannelContext>();
const helds = new Map<string, Held>();
export const TEST_CONSOLE_KEY = b64(random(SIZE.hash));

/**
 * A device's pairing with a test box, as the device holds it: in memory, and moving on at every connection as any
 * device's does (SPEC §3). What a test writes down for the box (admissions.json) is this pairing as it stands.
 */
export function held(boxId: string, me: Pick<Identity, "id">): Held {
  const key = JSON.stringify([boxId, me.id]);
  let value = helds.get(key);
  if (!value) helds.set(key, value = new Held(random(SIZE.hash)));
  return value;
}

/**
 * The calling end of a test connection: a stable, per-box channel context. A device's is its pairing as it stands
 * now, with what moves it on: asked for anew for every connection.
 */
export function context(boxId: string, me: Pick<Identity, "id">, role: ChannelContext["role"] = boxId === me.id ? "console" : "device"): ChannelContext & { chain?: Chain } {
  const root = roots.get(boxId);
  if (!root) throw new Error("test box root is missing");
  if (role === "device") return { rootFp: root.party.fp, slot: unb64(me.id), role, ...held(boxId, me).dial() };
  const key = JSON.stringify([boxId, me.id, role]);
  let value = contexts.get(key);
  if (!value) {
    value = {
      rootFp: root.party.fp,
      channelKey: role === "console" ? unb64(TEST_CONSOLE_KEY) : random(SIZE.hash),
      slot: unb64(me.id),
      role,
    };
    contexts.set(key, value);
  }
  return value;
}

/**
 * The answering end of a test connection, where the test answers for the box itself. It holds the very pairing the
 * calling end does (one program plays both), so it keeps nothing: the caller's step moves the key on for both.
 */
export function answering(boxId: string, me: Pick<Identity, "id">, role: ChannelContext["role"] = boxId === me.id ? "console" : "device"): ChannelContext & { chain?: ChainKeeper } {
  const { rootFp, slot, channelKey } = context(boxId, me, role);
  const chain: ChainKeeper | undefined = role === "device" ? { resume: true, candidate: () => Promise.resolve(), stepped: () => Promise.resolve() } : undefined;
  return { rootFp, slot, role, channelKey, chain };
}
