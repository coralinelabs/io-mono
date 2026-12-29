import { AcpHarness } from "../src/box/acp.ts";
import { Socket } from "../src/box/sandbox.ts";
import { assertEquals } from "./assert.ts";

// Drive the real ACP adapter through a message queue so no listener or sandbox is needed.
Deno.test("ACP prefers resume, reattaches the lead tools and falls back to legacy load or a fresh session", async () => {
  const open = Socket.open;
  const resume = { sessionCapabilities: { resume: {} } };
  for (const [agentCapabilities, method, missing] of [
    [resume, "session/resume", false],
    [{ ...resume, loadSession: true }, "session/resume", false],
    [{ loadSession: true }, "session/load", false],
    [resume, "session/resume", true],
  ] as const) {
    const calls: { method: string; params: { sessionId: string; cwd: string; mcpServers: { name: string }[] } }[] = [];
    const stream = new TransformStream<string, string>();
    const reader = stream.readable.getReader(), writer = stream.writable.getWriter();
    const socket: Pick<Socket, "closed" | "close" | "next" | "send"> = {
      closed: reader.closed,
      close: () => void writer.close(),
      next: () => reader.read().then(({ value }) => value ?? null),
      send: (text: string) => {
        const m = JSON.parse(text);
        calls.push(m);
        const answer = m.method === "initialize" ? { result: { protocolVersion: 1, agentCapabilities } }
          : m.method === "session/new" ? { result: { sessionId: "fresh" } }
          : m.method === "session/prompt" ? { result: { stopReason: "end_turn" } }
          : missing ? { error: { code: -32602, message: "session is not resumable: saved" } }
          : { result: { configOptions: [] } }; // dsh returns no sessionId on resume
        return writer.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...answer }));
      },
    };
    Socket.open = () => Promise.resolve(socket as Socket);
    const saved = { session: "saved", told: true, answered: true };
    const kept = { read: () => saved, write: (session: string) => saved.session = session, forget: () => {} };
    const harness = new AcpHarness("http://localhost/?token=t", { box: "/host.sock", token: "t" }, { kept, cwd: "/project" });
    try {
      const idle = () => Promise.resolve();
      await harness.start({ say: idle, delta: () => {}, activity: idle, ended: idle, failed: idle, agents: () => {}, gone: () => {} });
      assertEquals(harness.knows, missing ? "nothing" : "all");
      await harness.send("lead", "continue");
      assertEquals(calls.map((c) => c.method), ["initialize", method, ...(missing ? ["session/new"] : []), "session/prompt"]);
      const { sessionId, cwd, mcpServers } = calls[1].params;
      assertEquals([sessionId, cwd, mcpServers.map((s) => s.name)], ["saved", "/project", ["io", "computer"]]);
      assertEquals(saved.session, missing ? "fresh" : "saved");
      assertEquals(calls.at(-1)?.params.sessionId, saved.session);
    } finally {
      Socket.open = open;
      await harness.close();
      await reader.closed;
    }
  }
});
