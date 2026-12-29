/// <reference lib="deno.window" />
// A fresh background page, isolated so it can load its deployment target once
// and own its connections for the full lifetime of this disposable browser.
// Only IndexedDB and the click from the extension's page are simulated.
import "./browser-types.ts";
import { b64, random } from "../../src/core/bytes.ts";
import { pairLink } from "../../src/core/wire.ts";

export type Message =
  | { at: "connecting"; request: string; code: string }
  | { at: "open"; box: string; device: string; members: number; workspace: string; pending: boolean }
  | { at: "failed"; stage: string };

const page = globalThis as unknown as {
  onmessage: (e: MessageEvent<{ name: string; origin: string }>) => void;
  postMessage(message: Message): void;
};
page.onmessage = async ({ data: { name, origin } }) => {
  Object.defineProperty(globalThis, "__IO_EXTENSION__", { value: { relay: origin } });
  const { Session } = await import("../../app/src/session.ts");
  const { existingWorkspace } = await import("../../app/src/setup.ts");
  const { carried } = await import("../../app/src/press.ts");
  const store = await import("../../app/src/store.ts");
  store.useMemory();
  const ignore = () => {};
  const session = new Session({
    stage(s) {
      if (s.at === "connecting") {
        if ("note" in s || JSON.stringify(s).includes("io-let5.")) throw new Error("Private note exposed to the page.");
        page.postMessage({ at: s.at, request: s.request, code: s.code });
      } else if (s.at !== "none" && s.at !== "asked" && s.at !== "member") {
        page.postMessage({ at: "failed", stage: s.at });
      }
    },
    open(c) {
      page.postMessage({
        at: "open", box: c.boxId, device: c.me.id, members: c.roster.devices.size,
        workspace: session.rec?.how && "name" in session.rec.how ? session.rec.how.name : "", pending: !!session.rec?.joining,
      });
    },
    entry: ignore, delta: ignore, agents: ignore, screen: ignore, refused: ignore,
    door: ignore, changed: ignore, said: ignore,
  }, "Firefox on Linux");
  await session.load();
  const address = await existingWorkspace(name);
  session.offer(pairLink({ ...address, code: b64(random(32)) }));
  await session.go(carried(), name);
};
