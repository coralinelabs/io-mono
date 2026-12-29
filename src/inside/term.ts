// io-inside term: a shell in the sandbox, for your devices (through the box). It runs inside the sandbox, as its root:
// the sandbox is yours, so a terminal in it needs no approval (the host does; that is the door).
//   deno run --allow-net --allow-run --allow-env term.ts --host <ip> --port <p>
// Prints `io-term: http://<host>:<port>/?token=<random>`. A WebSocket per terminal: `?token=…&cmd=<command>` runs that
// command (`sh -c`) and closes when it ends; without `cmd`, an interactive shell on a pseudo-terminal (via `script`).
// Text frames in are input; text frames out are output; the socket closes with the exit code in the close reason.
import { sameToken } from "./env.ts";
const arg = (n: string, d: string) => {
  const i = Deno.args.indexOf(`--${n}`);
  return i >= 0 ? Deno.args[i + 1] : d;
};
const host = arg("host", "127.0.0.1"), port = +arg("port", "3083"), cwd = arg("cwd", "/work");
const token = crypto.randomUUID().replaceAll("-", "");
// What may wait in this service for one terminal, each way: input its program has not taken, output the box has not.
const MAX_WAITING = 1 << 20;

/** BSD script takes a command and its arguments after the output path. */
export function shellCommand(cmd: string | null, os = Deno.build.os): string[] {
  if (cmd) return ["sh", "-c", `exec 2>&1\n${cmd}`];
  return os === "darwin" ? ["script", "-q", "/dev/null", "bash", "-i"] : ["script", "-qfec", "bash -i", "/dev/null"];
}

if (import.meta.main) Deno.serve(
  { hostname: host, port, onListen: (a) => console.log(`io-term: http://${host}:${a.port}/?token=${token}`) },
  (req) => {
    const url = new URL(req.url);
    if (!sameToken(url.searchParams.get("token"), token)) return new Response("no", { status: 401 });
    if (req.headers.get("upgrade") !== "websocket") return new Response("websocket only", { status: 426 });
    const cmd = url.searchParams.get("cmd");
    const { socket, response } = Deno.upgradeWebSocket(req);
    socket.onopen = () => {
      // (in a session and a process group of its own, so that closing the terminal ends everything it started, not only
      // its shell; the interactive one needs script, SPEC §15)
      const argv = shellCommand(cmd);
      let child: Deno.ChildProcess;
      try {
        child = new Deno.Command(argv[0], {
          args: argv.slice(1),
          cwd,
          detached: true,
          stdin: "piped",
          stdout: "piped",
          stderr: "null",
          env: { TERM: "xterm-256color", HOME: Deno.env.get("HOME") || "/home/cora" },
        }).spawn();
      } catch {
        // (a shell that cannot be started ends this terminal, and not the service with it)
        return socket.close(1011, "the shell could not be started");
      }
      const input = child.stdin.getWriter();
      const end = () => {
        for (const [sig, after] of [["SIGHUP", 0], ["SIGKILL", 2000]] as const) {
          setTimeout(() => {
            try {
              Deno.kill(-child.pid, sig);
            } catch { /* already gone */ }
          }, after);
        }
      };
      let waiting = 0, over = false;
      socket.onmessage = (ev) => {
        if (over || socket.readyState !== WebSocket.OPEN) return;
        const bytes = new TextEncoder().encode(String(ev.data));
        if ((waiting += bytes.length) <= MAX_WAITING) return void input.write(bytes).then(() => waiting -= bytes.length, () => {});
        // A program that does not read is not typed at without end: nothing more is taken, and the terminal ends,
        // saying why. (A moment later, when what was on its way has come: the runtime cuts short a close that more
        // input runs into, and the reason would be lost.)
        over = true;
        setTimeout(() => (socket.close(4408, "more input than the program takes"), end()), 500);
      };
      socket.onclose = end;
      (async () => {
        for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
          // what the box has not taken yet is not read from the program: it waits in the program's own pipe, not here
          while (socket.readyState === WebSocket.OPEN && socket.bufferedAmount > MAX_WAITING) await new Promise((r) => setTimeout(r, 20));
          if (socket.readyState === WebSocket.OPEN) socket.send(chunk);
        }
        const { code } = await child.status;
        if (socket.readyState === WebSocket.OPEN) socket.close(1000, `exit ${code}`);
      })();
    };
    return response;
  },
);
