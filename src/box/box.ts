// The box daemon: the network-facing part of Io on the host. It answers channels, keeps the logs, carries the
// conversation between the person's devices and the agents, and proposes to the door what the devices approved. It
// holds the key it answers the network with and nothing else of value: not the computer's own key, so it cannot open
// the door by itself, cannot add a device the door would accept, and cannot write a start, a result or a refusal the
// door did not sign. Run it with Deno permissions limited to its own folder, the door's socket and the network.
//
// This file puts the daemon together, each part by who its other party is:
//   logs.ts     the store: the two logs, what waits in which lane, bounds and budgets
//   gate.ts     everything that touches a connection: admission, sessions, sync, lag (with pairing.ts: the open code)
//   runs.ts     the door: what is due is proposed, what the door signed is stored
//   agents.ts   the harnesses and the host tool; visits.ts: our agents in other boxes' chats
//   inside.ts   files, terminal and screen in the sandbox, over sandbox.ts (the one client for everything in there)
//   browse.ts   the person's own browser, where one of their devices lends it to the agent
// What a device asks for beyond reading arrives here (`Asks`), where those parts meet.
import { b64, random, unb64, utf8 } from "../core/bytes.ts";
import type { Pipe } from "../core/channel.ts";
import { zeroBytes } from "../core/harden.ts";
import type { Identity } from "../core/keys.ts";
import { APPROVAL_MINUTES, type Author, type Body, type Entry, isRunning, RULES, STATEMENTS, verifyRunning } from "../core/log.ts";
import { type KeptSecret, modelWords } from "../core/seal.ts";
import { type ModelStudioState, type StudioErrorCode } from "../core/studio.ts";
import { kdf2 } from "../core/suite.ts";
import type { ToBox } from "../core/wire.ts";
import { DoorAway, type DoorLink, Kept } from "../exec/link.ts";
import { Agents, FRESH_CONTEXT_CUTOFF, under, why } from "./agents.ts";
import { Browse } from "./browse.ts";
import { Gate } from "./gate.ts";
import type { Harness } from "./harness.ts";
import { Inside } from "./inside.ts";
import { readJournalHeader } from "./journal.ts";
import type { Logs } from "./logs.ts";
import { Pairing } from "./pairing.ts";
import { Runs } from "./runs.ts";
import { Visits } from "./visits.ts";

export { AGENT_TURNS } from "./agents.ts";
export { VISIT_PROMPTS } from "./visits.ts";

export class BoxServer {
  readonly me: Identity;
  readonly logs: Logs;
  /** Where the sandbox's programs listen now, as the door says (and what members reach there). */
  readonly inside = new Inside();
  #gate: Gate;
  #door: DoorLink;
  #consoleKey?: string;
  #runs: Runs;
  #agents: Agents;
  #visits: Visits;
  #browse: Browse;
  #studioCache?: ModelStudioState;
  #working = false; // the person's own agent (or one of its workers) is at work: its task is under way
  #expectsVisits: boolean;
  #forgetSession?: () => void; // (the session its own agent had is not to be given back: a model of another name answers now)
  #settle: number; // (how long a change of the model waits for the harness's agents to be done)
  #recalled: Promise<void> = Promise.resolve(); // settles when what `start` reads back from the chat is in
  #chatKeySync?: Promise<void>;
  #chatKeySyncAgain = false;
  #attesting = false;
  #attestAgain = false;

  /**
   * `me`: the key this daemon answers the network with (never the computer's own: the box's id is that one's).
   * `reach`: how another box is dialed, through the relay its owner named (for visits). `visits`: this box is run
   * with an agent for visits (it may attach later). `stopped`: called, with the reason, when the daemon cannot go on
   * (its records cannot be written): the connected devices have been told why; whoever runs the daemon ends it.
   * `workspace`: the person's own agent runs in a workspace the door keeps, so a stop of it is the door's (SPEC §7).
   * `bare`: that workspace runs on bare metal (SPEC §12), where nothing adds a bound secret to a request.
   */
  constructor(
    me: Identity,
    logs: Logs,
    door: DoorLink,
    o: { reach?: (boxId: string, relay: string) => Promise<Pipe>; visits?: boolean; stopped?: (why: Error) => void; workspace?: boolean; bare?: boolean; forgetSession?: () => void; settle?: number; consoleKey?: string } = {},
  ) {
    this.me = me;
    this.#door = door;
    this.#consoleKey = o.consoleKey;
    this.logs = logs;
    this.#expectsVisits = !!o.visits;
    this.#forgetSession = o.forgetSession;
    this.#settle = o.settle ?? 60_000;
    const you = (device: string): Author => ({ kind: "you", device });
    // (the gate first: an entry goes out to the devices before anything else here acts on it)
    this.#gate = new Gate(me, logs, new Pairing(logs.dir), {
      say: (device, m) =>
        this.#once(device, m.ref, async () => {
          const e = await logs.write(you(device), { type: "say", text: m.text, to: m.to?.length ? m.to : undefined, ref: m.ref });
          // (an agent that was waiting for the person's answer has these words as that answer: `heard` gives them to
          // whoever has not; and one that waits for a browser to be lent is answered, the words coming next)
          this.#agents.heard(m.text, m.to, e.hash);
          if (!m.to?.length || m.to.some((t) => under("lead", t))) this.#browse.wrote();
          return e;
        }),
      stop: async (device, frame) => {
        const { target } = frame;
        // a script: the door is told first, and the record of the stop is written after. Neither waits for the other:
        // stopping is no privilege, and is held up by nothing
        const script = logs.chat.requests.has(target);
        if (script) void this.#runs.stop(target);
        // (a question, or a secret that is asked for: closed by its record, and nothing is running to stop)
        const agent = !script && !logs.chat.asks.has(target), home = agent && under("lead", target);
        // The person's own agent, or one of its workers (one stop either way, SPEC §7): the door ends every program
        // of it and starts its harness again, and what it was in the middle of is stored first, marked as cut off,
        // so that the record reads in the order things happened: the half answer, then the stop. (An agent beside
        // it, by its name: its task is stopped, SPEC §13.)
        // (its use of the person's browser ends first, before anything is waited for: the browser that is lent is told,
        // what waits is answered, and no call of it that was queued is carried after this)
        if (home) this.#browse.stopped();
        const line = agent ? await this.#agents.stop(target, { device, frame }) : undefined;
        const e = await logs.write(you(device), { type: "stop", target });
        // And stopping it withdraws what it and its workers asked: what has not begun is withdrawn (nobody waits for
        // it any more), what runs is stopped as a card's stop does, and what it asked the person is closed. Each by
        // name, as that device (the door reads that in the chat, and runs a stopped request on no yes). What was on
        // its way into the records is waited for first: its programs are ended now, and nothing more comes.
        if (home) {
          await this.#agents.settled();
          await this.#withdraw(device);
          if (line) logs.note(line);
        }
        return e.hash;
      },
      // what the person picks of what the box's agent asked: the chat's rules say whether the question is open
      answer: async (device, m) => (await logs.write(you(device), { type: "answer", question: m.question, picked: m.picked })).hash,
      // The key a secret for a request is sealed for: the door's to make, hold and sign. Passed on as it is.
      sealkey: (device, request) =>
        this.#runs.sealKey(device, request).catch(async (e) => {
          // (one the door took and keeps: what it said to the device that sealed it was lost. The chat is told now)
          if (e instanceof Kept) {
            await logs.write({ kind: "box" }, { type: "kept", secret: request, device: e.device }).catch(() => {});
            throw new Error("that secret was saved already");
          }
          throw e instanceof DoorAway ? new Error("your computer's door did not answer") : e;
        }),
      // A secret, sealed for the door: handed over as it came, and what the door answers is what is said. The sealed
      // bytes are kept nowhere here. The door names the device that sealed what it keeps: that goes into the record.
      secret: async (device, m) => {
        const asked = logs.chat.asks.get(m.request);
        if (!asked?.secret) throw new Error("that is no request for a secret in this conversation");
        if (asked.end?.how === "kept") throw new Error("that secret was saved already");
        const by = await this.#runs.keep(device, { request: m.request, purpose: m.purpose, envelope: m.envelope }).catch((e) => {
          // (it may have kept it and lost its answer: that is not known, and is not said as a no)
          throw e instanceof DoorAway ? new Error("your computer's door did not answer: whether it was saved is not known. Save it again: if it was, you are told so") : e;
        });
        // (two that came together: the door kept one, and one entry says so)
        const said = await logs.write({ kind: "box" }, { type: "kept", secret: m.request, device: by }).catch((e) => {
          if (logs.chat.asks.get(m.request)?.end?.how !== "kept") throw e;
        });
        if (door.studio) {
          void this.#runs.studio({ op: "get" }).then((r) => {
            if (r && typeof r === "object" && "state" in r && r.state) {
              const st = r.state as ModelStudioState;
              this.#studioCache = st;
              this.#gate.studio(st.n);
            }
          }).catch(() => {});
        }
        return said?.hash;
      },
      // The vault (§6.9): each device's copy of its key, and the key sealed for the door; passed on as they are, for
      // the device the session is.
      vaultkey: (device) =>
        this.#runs.vaultKey(device).catch((e) => {
          throw e instanceof DoorAway ? new Error("your computer's door did not answer") : e;
        }),
      unlock: async (device, m) => {
        await this.#runs.unlock(device, { envelope: m.envelope }).catch((e) => {
          throw e instanceof DoorAway ? new Error("your computer's door did not answer") : e;
        });
        await this.#syncChatKey().catch((e) => console.error(`io-box: chat unlock sync failed: ${why(e)}`));
      },
      // The box's model, as the person sets it in the settings (§18): asked of the door as that device asks it (a key
      // typed there comes sealed for the door, and is handed over as it came), and said in the chat under its name
      model: (device, m) =>
        this.#deviceModel(device, m).catch((e) => {
          throw e instanceof DoorAway ? new Error("your computer's door did not answer") : e;
        }),
      ...(door.studio
        ? {
          studio: (device: string, m: Extract<ToBox, { t: "studio" }>) =>
            this.#deviceStudio(device, m).catch((e) => {
              throw e instanceof DoorAway ? new Error("your computer's door did not answer") : e;
            }),
        }
        : {}),
      rules: () =>
        this.#rules().catch((e) => {
          throw e instanceof DoorAway ? new Error("your computer's door did not answer") : e;
        }),
      modelkey: (device) =>
        this.#runs.modelKey(device).catch((e) => {
          throw e instanceof DoorAway ? new Error("your computer's door did not answer") : e;
        }),
      // what the door keeps, in its own signed words; with `forget`, after it let go of that one (said in the chat)
      secrets: async (m) => {
        const list = await this.#runs.secrets(m.nonce, m.forget).catch((e) => {
          throw e instanceof DoorAway ? new Error("your computer's door did not answer") : e;
        });
        if (list.forgot) {
          logs.note(`The secret ${m.forget} was removed: this computer keeps it no more.`);
          if (door.studio) {
            void this.#runs.studio({ op: "get" }).then((r) => {
              if (r && typeof r === "object" && "state" in r && r.state) {
                const st = r.state as ModelStudioState;
                this.#studioCache = st;
                this.#gate.studio(st.n);
              }
            }).catch(() => {});
          }
        }
        return { text: list.text, sig: list.sig };
      },
      ask: (device, m) =>
        this.#once(device, m.ref, () => logs.write(you(device), { type: "request", command: m.command, cwd: m.cwd, timeout: m.timeout, sudo: m.sudo === true ? true : undefined, ref: m.ref })),
      sign: (by, m) => this.#sign(by, m),
      challenge: (device, action) => door.challenge(device, action),
      letkey: (device, request) => door.letKey(device, request),
      let: (device, m) => door.let(device, m),
      guest: async (by, m) => {
        // stored under its box's id, as one of the agents that were invited; then our agents that it names hear it
        const to = m.to?.length ? m.to : undefined, e = await logs.write(by, { type: "say", text: m.text, to });
        this.#agents.guest(by.agent, by.box, m.text, to);
        return e.hash;
      },
      attest: (nonce) => this.#runs.checkpoint(nonce),
      talking: () => this.#agents.talking(),
      writing: (agent) => this.#agents.writing(agent),
      files: (m) => this.inside.files(m),
      shared: (m) => this.inside.shared(m),
      wrote: async (by, path) => {
        // (only a path that is the folder's is noted, and only one the conversation can hold as a path)
        this.inside.sharedPath(path);
        if (path.length > 1024) throw new Error("a path of at most 1,024 characters, for a file a guest writes");
        await logs.write(by, { type: "activity", text: "writes a file in the shared folder", path });
      },
      term: (port, m) => this.inside.term(port, m),
      screen: (port, m) => this.inside.screen(port, m),
      browser: (device, port, m) => this.#browse.heard(device, port, m),
    });
    this.#runs = new Runs(logs, door, (name, url) => this.inside.at(name, url), () => void this.#syncChatKey().catch((e) => console.error(`io-box: chat unlock sync failed: ${why(e)}`)));
    // (who lends a browser goes to every device; a device's name is the list's)
    this.#browse = new Browse({ tell: (list) => this.#gate.browsers(list), name: (d) => logs.roster.devices.get(d)?.name ?? "a browser", most: () => this.#agents.callTime() });
    // the agents' list goes to the devices; and where the person's own agent's task has ended (none of it is at work
    // any more), a browser lent for that task is told so
    this.#agents = new Agents(logs, {
      delta: (agent, text) => this.#gate.delta(agent, text),
      void: (agent) => this.#gate.void(agent),
      agents: (list) => {
        this.#gate.agents(list);
        const working = list.some((a) => a.state === "working" && under("lead", a.name));
        if (this.#working && !working) this.#browse.idle();
        this.#working = working;
      },
    });
    this.#agents.browser = (agent, a, gone) => this.#browse.call(agent, a, gone);
    this.#agents.bare = !!o.bare;
    if (o.workspace) this.#agents.end = (device, frame) => this.#runs.end(device, frame);
    // the secrets are the door's: the agent's tools are told their names and what each is for, never a value
    this.#agents.secrets = {
      list: async () => (JSON.parse((await this.#runs.secrets()).text) as { secrets: KeptSecret[] }).secrets,
      run: (names, o, gone) => this.#runs.withSecrets(names, o, gone),
    };
    // (a task for an agent beside the person's own is the door's to run, as that agent, in the workspace)
    this.#agents.tasks = (t, line, gone) => this.#runs.agent(t, line, gone);
    this.#agents.activeGraphId = () => this.#studioCache?.activeGraphId || undefined;
    this.#agents.seatPolicy = (agentName) => {
      const st = this.#studioCache;
      if (!st || !st.activeGraphId) return undefined;
      const g = st.graphs.find((x) => x.id === st.activeGraphId);
      const seat = g?.subagents.find((s) => s.agent === agentName);
      if (!g || !seat) return undefined;
      return { graphId: g.id, seatId: seat.id, ...(seat.subsub ? { subsub: seat.subsub } : {}) };
    };
    // (the box's model, as its agent asks the door: in effect once its turn is over, and said in the conversation, SPEC §18)
    // (its agent's `set_model`: the door looks at an address, without a key and counted; nothing here sets a model)
    this.#agents.model = (q) => this.#runs.model({ look: q.look });
    this.#agents.waits = () => this.whyNoAgent();
    this.#agents.abroad = this.#visits = new Visits(me, logs, this.#agents, o.reach ?? (() => Promise.reject(new Error("no way to reach other boxes"))));
    // the door reads on after every statement, and says how far it has come: whoever signed learns that the door has it
    logs.listen((log, e) => {
      if (log !== "box") return;
      if (e.body.type === "history.reset") {
        this.#forgetSession?.();
        this.#agents.resetHistory();
        this.#runs.resetChat();
      }
      this.#attest();
    });
    // records that cannot be written: the devices are told why, in the box's own words, and its owner ends it
    void logs.failed.then((reason) => {
      this.#gate.say(`${reason.message}: Io has stopped on your computer until that is put right.`);
      o.stopped?.(reason);
    });
  }

  /**
   * Begins what goes on by itself: following the door (and proposing to it what is due), and our agents' visits.
   * Settles when what was said before this daemon started has been counted: whoever runs the daemon starts taking
   * connections then (one taken earlier waits for it all the same).
   */
  reloadGuests(): Promise<void> {
    return this.#gate.reloadGuests();
  }

  start(): Promise<void> {
    // (a stop of the agent that a daemon before this one did not finish is finished first: nothing it withdraws is
    // put to the door before its stop is in the records)
    this.#recalled = (async () => {
      await this.#gate.load(this.#consoleKey);
      await this.#syncChatKey().catch(() => {});
      if (!this.logs.chatLocked) await this.#unfinished();
      this.#runs.start();
      if (!this.logs.chatLocked) await this.#agents.recall();
      const loadStudio = async () => {
        for (let delay = 250; !this.#studioCache; delay = Math.min(delay * 2, 10_000)) {
          const r = await this.#runs.studio({ op: "get" }).catch(() => undefined);
          if (r && typeof r === "object" && "state" in r && r.state) {
            this.#studioCache = r.state as ModelStudioState;
            return;
          }
          if (r && typeof r === "object" && r.code === "unsupported") return;
          if (this.#closed) return;
          await new Promise((done) => setTimeout(done, delay));
        }
      };
      void loadStudio();
    })();
    this.#visits.ready();
    return this.#recalled;
  }

  /**
   * Fetches a derived per-file key from Door when open, unlocking or upgrading chat.log on disk
   * so master `K_j` never leaves Door. Coalesces concurrent triggers via `#chatKeySyncAgain`.
   */
  #syncChatKey(): Promise<void> {
    if (this.#chatKeySync) {
      this.#chatKeySyncAgain = true;
      return this.#chatKeySync;
    }
    const finishUnlock = async (wasLocked: boolean, seedKey: Uint8Array) => {
      const owedKey = await kdf2(seedKey, utf8.encode(this.logs.boxId), "io/7 owed.json", 32);
      try {
        await this.#agents.unlockOwed(owedKey);
      } finally {
        zeroBytes(owedKey);
      }
      if (wasLocked && !this.logs.chatLocked) {
        await this.#unfinished();
        await this.#agents.recall();
        this.#runs.resync();
        this.#gate.chatUnlocked();
      }
    };
    const run = async () => {
      do {
        this.#chatKeySyncAgain = false;
        if (!this.logs.chatLocked && this.logs.chatEncrypted) return;
        const chatPath = `${this.logs.dir}/chat.log`;
        if (!this.#runs.hasJournalFileKey) return;
        const header = await readJournalHeader(chatPath).catch(() => undefined);
        if (header?.partial) return;
        if (header && (header.version === 6 || header.version === 7) && header.salt) {
          const encoded = await this.#runs.journalFileKey(b64(header.salt), header.version).catch(() => null);
          if (!encoded) return;
          const fileKey = unb64(encoded, 64);
          try {
            const wasLocked = this.logs.chatLocked;
            if (header.version === 6) {
              // Fetch the v7 target key BEFORE unlocking so v6 -> v7 migrates atomically inside one #withExclusive() call.
              const v7Salt = random(32);
              const enc7 = await this.#runs.journalFileKey(b64(v7Salt), 7).catch(() => null);
              if (!enc7) return;
              const fk7 = unb64(enc7, 64);
              try {
                await this.logs.unlockChat(
                  { fileKey, fileSalt: header.salt },
                  { migrateV5: true, migrateFileKey: fk7, migrateFileSalt: v7Salt },
                );
                await finishUnlock(wasLocked, fk7);
              } finally {
                zeroBytes(fk7);
              }
            } else {
              await this.logs.unlockChat({ fileKey, fileSalt: header.salt }, { migrateV5: false });
              await finishUnlock(wasLocked, fileKey);
            }
          } finally {
            zeroBytes(fileKey);
          }
        } else {
          const v7Salt = random(32);
          const encoded = await this.#runs.journalFileKey(b64(v7Salt), 7).catch(() => null);
          if (!encoded) return;
          const fileKey = unb64(encoded, 64);
          try {
            const wasLocked = this.logs.chatLocked;
            await this.logs.unlockChat({ fileKey, fileSalt: v7Salt }, { migrateV5: true });
            await finishUnlock(wasLocked, fileKey);
          } finally {
            zeroBytes(fileKey);
          }
        }
      } while (this.#chatKeySyncAgain);
    };
    return this.#chatKeySync = run().finally(() => this.#chatKeySync = undefined);
  }

  /**
   * What a stop of the person's own agent withdraws (SPEC §7), written as `device`, or as a device that is in if that
   * one was removed meanwhile (`before`: only what came before that entry). Each request's stop reaches the door too.
   */
  async #withdraw(device: string, before?: number): Promise<void> {
    const { requests, cards } = this.#agents.withdrawn(before);
    for (const target of [...requests, ...cards]) {
      const by = this.logs.roster.devices.has(device) ? device : this.logs.roster.devices.keys().next().value;
      if (by === undefined) return console.error("io-box: what the agent asked was not withdrawn: no device is in");
      if (requests.includes(target)) void this.#runs.stop(target);
      await this.logs.write({ kind: "you", device: by }, { type: "stop", target }).catch((err) => console.error(`io-box: something the agent asked was not withdrawn: ${why(err)}`));
    }
  }

  /** A stop of the agent whose withdrawals a daemon before this one left half done: the newest such stop is finished. */
  async #unfinished(): Promise<void> {
    const { requests, cards } = this.#agents.withdrawn();
    if (!requests.length && !cards.length) return;
    const first = Math.min(...[...requests, ...cards].map((h) => (this.logs.chat.requests.get(h) ?? this.logs.chat.asks.get(h))!.seq));
    try {
      for await (const e of this.logs.back()) {
        if (e.seq < first) break;
        if (e.body.type === "stop" && e.by.kind === "you" && under("lead", e.body.target)) return await this.#withdraw(e.by.device, e.seq);
      }
    } catch (e) {
      console.error(`io-box: the stops could not be read back: ${why(e)}`);
    }
  }

  /**
   * Serves one incoming connection until it ends. `console`: it came in at the computer's own socket. (Nobody is
   * heard before what was said before this daemon started has been counted: a restart is no new allowance.)
   */
  allowM1(m1: Uint8Array): Promise<boolean> {
    return this.#gate.allowM1(m1);
  }

  async serve(pipe: Pipe, o: { console?: boolean; m1?: Uint8Array } = {}): Promise<void> {
    await this.#recalled;
    return await this.#gate.serve(pipe, o);
  }

  /** Serves conversations through a harness until it goes away (see agents.ts); `visits`: it is the visits account's. */
  attach(harness: Harness, o: { visits?: boolean } = {}): Promise<{ ended: Promise<string>; stopped: () => boolean }> {
    return this.#agents.attach(harness, o);
  }

  /** An agent's `host` tool, called from inside this process (a stand-in harness): ask, and wait for what becomes of it. */
  request(agent: string, command: string): Promise<string> {
    return this.#agents.request({ agent, command });
  }

  /** Whether our agent is in that visit's conversation now (`<box>/<agent>`): allowed, and joined. */
  visiting(visit: string): boolean {
    return this.#visits.has(visit);
  }

  /** The visits account's way to the shared folders of the boxes its agent is in (see `Agents.sharedAbroad`). */
  abroad(path: string, token: string, opts?: { scopedOnly?: boolean }): Promise<void> {
    return this.#agents.sharedAbroad(path, token, opts);
  }

  /** Mints or returns a distinct per-visit capability token bound strictly to one `<box>/<agent>` visit. */
  visitToken(visit: string): string {
    return this.#agents.visitToken(visit);
  }

  /** The person's own agent's `host` tool, on its Unix socket (see agents.ts); `token`: that harness's own, required. */
  host(path: string, token: string): Promise<void> {
    return this.#agents.host(path, token);
  }

  /** Scoped Tier 1 -> Tier 2 subsubagent delegation broker socket (`/run/io-delegate/delegate.sock`). */
  delegateSocket(path: string): Promise<void> {
    return this.#agents.delegateSocket(path);
  }

  /** Something the person should know, said in the chat by the box itself. */
  notice(text: string): void {
    this.logs.note(text);
  }

  /**
   * The box's model (SPEC §18), as one of the person's devices asks the door through this daemon, which carries and
   * sets nothing: what an address lists (a look the device signed), or a statement the device signed, which is in
   * the box log by now (`set`: its entry), with the key its seal names. A statement the door takes is made once this
   * box's agents are at work no more.
   */
  async #deviceModel(device: string, m: Extract<ToBox, { t: "model" }>): Promise<Record<string, unknown>> {
    if (m.look) {
      return await this.#runs.model({
        look: {
          ...(m.look.url ? { url: m.look.url } : {}),
          ...(m.look.providerId ? { providerId: m.look.providerId } : {}),
          ...(m.look.name ? { name: m.look.name } : {}),
        },
        device,
        time: m.look.time,
        sig: m.look.sig,
      });
    }
    if (m.set === undefined) throw new Error("not a question about the model");
    const r = await this.#runs.model({ set: m.set, device, grant: m.grant, ...(m.sealed ? { sealed: m.sealed } : {}) });
    if (r.ok) {
      // (the agent's card, if the statement named one, is closed now: its tool is answered, and its turn can end)
      const s = this.logs.roster.models.get(m.set), a = s?.ask !== undefined ? this.logs.chat.asks.get(s.ask) : undefined;
      if (s && a?.model && !a.end) await this.logs.write({ kind: "box" }, { type: "model.set", ask: a.hash, device: s.by }).catch((err) => console.error(`io-box: the agent's card was not closed: ${why(err)}`));
      if (m.fresh === true) this.#switchFresh = true;
      void this.#switch();
    }
    return r;
  }

  async #deviceStudio(
    device: string,
    m: Extract<ToBox, { t: "studio" }>,
  ): Promise<{ state?: ModelStudioState; error?: string; code?: StudioErrorCode }> {
    const r = await this.#runs.studio({
      op: m.op,
      device,
      ...(m.input !== undefined ? { input: m.input } : {}),
      ...(m.providerId !== undefined ? { providerId: m.providerId } : {}),
      ...(m.graph !== undefined ? { graph: m.graph } : {}),
      ...(m.activate !== undefined ? { activate: m.activate } : {}),
      ...(m.graphId !== undefined ? { graphId: m.graphId } : {}),
      ...(m.shown !== undefined ? { shown: m.shown } : {}),
      ...(m.sealed !== undefined ? { sealed: m.sealed } : {}),
      ...(m.secretRequest !== undefined ? { secretRequest: m.secretRequest } : {}),
      ...(m.grant !== undefined ? { grant: m.grant } : {}),
    });
    if (r && typeof r === "object" && "state" in r && r.state) {
      const state = r.state as ModelStudioState;
      this.#studioCache = state;
      if (m.op !== "get") this.#gate.studio(state.n);
      if (r.held === true) {
        if (m.fresh === true) this.#switchFresh = true;
        void this.#switch();
      } else if (m.fresh === true) {
        this.#agents.markFreshCutoff();
        this.#forgetSession?.();
        await this.logs.write({ kind: "box" }, { type: "say", text: FRESH_CONTEXT_CUTOFF }).catch((err) => {
          console.error(`io-box: fresh-context cutoff could not be written to chat.log: ${why(err)}`);
        });
      }
      return { state };
    }
    return {
      error: typeof r?.error === "string" ? r.error : "studio request failed",
      code: (r?.code === "conflict" || r?.code === "unsupported" || r?.code === "locked" || r?.code === "invalid"
        ? r.code
        : "invalid") as StudioErrorCode,
    };
  }

  /** The box's records are moved to the rules this Io reads (SPEC §5.2), by the computer's own statement, which the door signs: before a model is first stated. */
  async #rules(): Promise<void> {
    const ok = await this.#runs.rules();
    if (!ok) return;
    await this.logs.append("box", { kind: "computer" }, ok.text, ok.sig).catch((err) => {
      // (two devices asked at once: one of the two statements is the one that moved them)
      if (this.logs.roster.rules < RULES) throw err;
    });
  }
  /** The number of the last choice of a model this daemon said in the conversation. */
  #saidModel = 0;
  #switching?: Promise<void>;
  #switchAgain = false;
  #switchFresh = false;
  #closed = false;

  /**
   * Why the door starts no agent now (SPEC §13, §18): its sentence for the person, its kind, and whether that ends by
   * itself (`soon`: a trial's key that is on its way); `{}` where it starts one, or one runs; nothing where the door
   * cannot be asked.
   */
  async whyNoAgent(): Promise<{ words?: string; kind?: string; soon?: boolean } | undefined> {
    const r = await this.#runs.model({ why: true }).catch(() => undefined);
    if (!r || typeof r !== "object" || r.refused !== undefined) return undefined;
    return typeof r.waits === "string" && typeof r.kind === "string" ? { words: r.waits.replace(/\s+/g, " ").slice(0, 400), kind: r.kind, soon: r.soon === true } : {};
  }

  /**
   * Whoever keeps the person's own agent's harness attached looks whether one is coming, while none is attached
   * (SPEC §13): what the person said meanwhile waits for it, or is let go and told why; their devices are told.
   */
  expect(): Promise<void> {
    return this.#agents.expect();
  }

  /** ...and says that the one that runs cannot be reached (`why`, in Io's words): what waited for it is let go, and what is said until one is attached is told so. */
  unreached(why: string): void {
    this.#agents.unreached(why);
  }

  /**
   * The change the door holds is made, once the agents are done: at most one waits at a time (the newest is the
   * door's). The conversation is told what the door answers it made, once for each number: who set it, what it is and
   * where. The daemon knows none of it by itself.
   */
  #switch(): Promise<void> {
    if (this.#switching) {
      this.#switchAgain = true;
      return this.#switching;
    }
    return this.#switching = (async () => {
      do {
        this.#switchAgain = false;
        // (a task handed to an agent beside the person's own goes on: that agent does not run on the box's model, SPEC §13)
        await this.#agents.idle(this.#settle);
        // (its attachment is over from here, and the session it had is not given back: the one it is started in asks
        // the new model by its own name; both before the door starts it again, which it does at once)
        const undo = this.#agents.restarting();
        this.#forgetSession?.();
        const fresh = this.#switchFresh;
        this.#switchFresh = false;
        if (fresh) {
          this.#agents.markFreshCutoff();
          await this.logs.write({ kind: "box" }, { type: "say", text: FRESH_CONTEXT_CUTOFF }).catch((err) => {
            console.error(`io-box: fresh-context cutoff could not be written to chat.log: ${why(err)}`);
          });
        }
        const r = await this.#runs.model({ now: true }).catch((e) => ({ refused: String((e as Error)?.message ?? e) } as Record<string, unknown>));
        const ok = r.ok as { to?: unknown; name?: unknown; as?: unknown; n?: unknown; by?: unknown } | undefined;
        if (!ok || typeof ok.to !== "string" || typeof ok.n !== "number") {
          undo?.();
          this.notice(`The model was not changed (${String(r.refused ?? "the door answered something else")}). Set it again.`);
          continue;
        }
        if (ok.n <= this.#saidModel) {
          undo?.();
          continue;
        }
        this.#saidModel = ok.n;
        const by = typeof ok.by === "string" ? ok.by : "", who = by === this.logs.boxId ? "This computer (io model)" : this.logs.roster.devices.get(by)?.name ?? "A device that has left since";
        this.notice(`${who} set the model to ${modelWords(ok.to, typeof ok.name === "string" ? ok.name : undefined, typeof ok.as === "string" ? ok.as : undefined)}: the agent ${undo ? "starts again" : "starts"} on it now.`);
      } while (this.#switchAgain && !this.#closed);
    })().finally(() => this.#switching = undefined);
  }

  /** A device's mark on what it sends: the same mark again is the same message, answered with the entry it became (the log holds the rule). */
  async #once(device: string, ref: string | undefined, store: () => Promise<Entry>): Promise<string> {
    const became = () => ref === undefined ? undefined : this.logs.chat.refs.get(`${device}/${ref}`);
    try {
      return became() ?? (await store()).hash;
    } catch (e) {
      const first = became(); // (two that came together: the log took one and refused the other)
      if (first) return first;
      throw e;
    }
  }

  /**
   * A statement for the box log. The log's rules judge it. What they cannot see, the daemon looks at first, so that
   * a device is told at once instead of signing something that would take no effect: the door's time (which is this
   * computer's), the chat, and whether this box has an agent for visits at all.
   */
  async #sign(by: Author, m: Extract<ToBox, { t: "sign" | "decide" | "device.add" }>): Promise<Entry> {
    let b: Body;
    try {
      b = JSON.parse(m.text);
    } catch {
      throw new Error("not a statement");
    }
    if (!b || typeof b.type !== "string" || !STATEMENTS.has(b.type)) throw new Error("not a statement");
    if (b.type === "decide") {
      const { requests } = this.logs.chat, req = requests.get(String(b.request)), g = b.grant;
      if (!req) throw new Error("no such request");
      if (req.result) throw new Error("it has run already");
      if (req.started) throw new Error("it is running already");
      if (req.over) throw new Error("the door has said that it will not run that request: it is over");
      // (withdrawn: the door reads the stop in the chat, and would run it on no yes)
      if (req.stopped) throw new Error("that request was stopped before it began: it will not run");
      // (as the door will judge it, §6.2: a yes names the door's running time its device was given, and has nothing
      // left when that is not the door's own word, is from another start of the computer, or is a quarter of an hour
      // of running time back; said now, so that the request's one decision is not spent on a yes that cannot run.
      // A door that does not answer just now is not asked twice: it will judge the yes itself.)
      const now = b.run ? await this.#runs.checkpoint().then((c) => c.time, () => undefined) : undefined;
      if (now) {
        const t = b.time, age = isRunning(t) && t.boot === now.boot ? now.up - t.up : NaN;
        const own = isRunning(t) && !!this.logs.roster.root && await verifyRunning(this.logs.roster.root.key, this.logs.boxId, t);
        if (!own || !(age >= 0 && age < APPROVAL_MINUTES * 60_000)) {
          throw new Error("that yes does not name the door's running time of the last quarter of an hour: the door would not take it");
        }
      }
      // (looked at again after the door was asked: the request may have transitioned meanwhile)
      if (req.result) throw new Error("it has run already");
      if (req.started) throw new Error("it is running already");
      if (req.over) throw new Error("the door has said that it will not run that request: it is over");
      if (req.stopped) throw new Error("that request was stopped before it began: it will not run");
      // a window is for its own request's level, and covers what is asked after a request of this chat that is not before its own
      const last = g && requests.get(String(g.after));
      if (g && !(last && last.seq >= req.seq && (g.level === "sudo") === !!req.sudo)) throw new Error("that window does not fit its request");
    }
    if (b.type === "visit.add" && !this.#expectsVisits && !this.#agents.visiting) {
      throw new Error("this box has no agent for visits: nobody would answer there. Start it with one, then allow the visit");
    }
    if (m.t === "device.add" || (m.t === "decide" && b.type === "decide" && b.run)) {
      const device = by.kind === "computer" ? this.logs.boxId : by.kind === "you" ? by.device : "";
      await this.#door.authorize(device, m);
      if (b.type === "device.add") await this.#gate.stage(await this.#door.admission(b.key, b.requestId));
      // Re-verify decide preconditions after awaiting Door authorization (closes TOCTOU window).
      if (b.type === "decide") {
        const req = this.logs.chat.requests.get(String(b.request));
        if (!req) throw new Error("no such request");
        if (req.result) throw new Error("it has run already");
        if (req.started) throw new Error("it is running already");
        if (req.over) throw new Error("the door has said that it will not run that request: it is over");
        if (req.stopped) throw new Error("that request was stopped before it began: it will not run");
      }
    }
    return await this.logs.append("box", by, m.text, m.sig);
  }

  /**
   * The door is asked how far it has read, and its signed word goes to every device and to the console. One question
   * at a time, and one more if statements came meanwhile.
   */
  #attest(): void {
    if (this.#attesting) return void (this.#attestAgain = true);
    this.#attesting = true;
    void (async () => {
      do {
        this.#attestAgain = false;
        this.#gate.checkpoint(await this.#runs.checkpoint());
      } while (this.#attestAgain);
    })().catch((e) => e instanceof DoorAway || console.error(`io-box: the door gave no checkpoint: ${why(e)}`)).finally(() => this.#attesting = false);
  }

  close(): void {
    this.#closed = true;
    this.#runs.close();
    this.#visits.close();
    this.#gate.close();
    this.#agents.close();
    this.inside.close();
  }
}
