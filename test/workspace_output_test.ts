// A task's output through the door's own workspace client, over the monitor's Unix socket (SPEC §12): a stand-in for Io's
// agent in the machine sends what it sends, base64 pieces and the exit. No machine is started.
import { openWorkspace } from "../src/door/workspace/index.ts";
import { monitorApi } from "../src/door/workspace/cloud-hypervisor.ts";
import type { Started } from "../src/door/sandbox.ts";
import { lineReader, writeLine } from "../src/door/socket.ts";
import { assert, assertEquals } from "./assert.ts";

async function run(check: (child: Started, peer: Deno.Conn, next: () => Promise<string>) => Promise<void>) {
  const dir = await Deno.makeTempDir();
  await Deno.mkdir(`${dir}/run`);
  const listener = Deno.listen({ transport: "unix", path: `${dir}/run/vsock.sock` });
  const vm = openWorkspace({ dir, kit: dir, network: `${dir}/net`, reach: `${dir}/reach`, opt: {}, tools: { net: "tools/io-net", scope: "tools/io-scope" } });
  const child = vm.agent("coder").spawn(["/opt/io/runner"]);
  const conn = await listener.accept(), next = lineReader(conn);
  try {
    assertEquals(await next(), "CONNECT 700");
    await conn.write(new TextEncoder().encode("OK 700\n"));
    const m = JSON.parse(await next());
    assertEquals([m.op, m.user, m.agent], ["run", "coder", true]);
    await check(child, conn, next);
  } finally {
    try {
      conn.close();
    } catch { /* the guest ended */ }
    listener.close();
    // Also release a blocked piece if an assertion failed.
    await Promise.allSettled([child.stdout.cancel(), child.stderr.cancel()]);
    await child.status;
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("workspace output: either full task pipe holds up the next piece until its reader takes one", async () => {
  for (const field of ["o", "e"] as const) {
    await run(async (child, conn) => {
      const other = field === "o" ? "e" : "o", piece = "x".repeat(36 << 10);
      const full = field === "o" ? child.stdout : child.stderr, marker = field === "o" ? child.stderr : child.stdout;
      const seen = new Response(marker).text();
      for (const data of [piece, "2", "3"]) await writeLine(conn, { [field]: btoa(data) });
      await writeLine(conn, { [other]: btoa("passed") });
      await writeLine(conn, { exit: 0 });
      conn.close();
      assertEquals(await Promise.race([seen, new Promise((r) => setTimeout(() => r("waiting"), 50))]), "waiting");
      const read = full.getReader();
      try {
        assertEquals((await read.read()).value?.length, piece.length);
        // Just one read makes room for the third piece. The marker and exit can now pass while two remain.
        assertEquals(await seen, "passed");
        assertEquals((await child.status).code, 0);
        for (const s of ["2", "3"]) assertEquals(new TextDecoder().decode((await read.read()).value), s);
        assert((await read.read()).done);
      } finally {
        read.releaseLock();
      }
    });
  }
});

Deno.test("workspace output: cancelling a full pipe keeps the other pipe and the exit status", async () => {
  await run(async (child, conn) => {
    for (let i = 0; i < 4; i++) await writeLine(conn, { o: btoa("a piece") });
    await writeLine(conn, { e: btoa("finished") });
    await writeLine(conn, { exit: 7 });
    conn.close();
    await child.stdout.cancel();
    assertEquals(await new Response(child.stderr).text(), "finished");
    assertEquals((await child.status).code, 7);
  });
});

Deno.test("workspace output: an oversized piece is refused as it comes off the machine", async () => {
  await run(async (child, conn) => {
    await writeLine(conn, { o: btoa("x".repeat((36 << 10) + 1)) });
    await writeLine(conn, { exit: 0 }).catch(() => {});
    conn.close();
    const output = await child.output();
    assert(!output.success && output.stdout.length === 0 && new TextDecoder().decode(output.stderr).includes("36 KiB"));
  });
});

Deno.test("workspace output: a stop reaches the guest while both task pipes are full", async () => {
  await run(async (child, conn, next) => {
    for (let i = 0; i < 3; i++) {
      for (const field of ["o", "e"]) await writeLine(conn, { [field]: btoa(String(i)) });
    }
    child.kill("SIGTERM");
    assertEquals(JSON.parse(await next()), { kill: "SIGTERM" });
    await writeLine(conn, { exit: null, signal: "SIGTERM" });
    conn.close();
    // The exit must arrive before either stream has a reader. The queued prefix is still there.
    assertEquals((await child.status).signal, "SIGTERM");
    const output = await child.output();
    assertEquals([new TextDecoder().decode(output.stdout), new TextDecoder().decode(output.stderr)], ["01", "01"]);
  });
});

/**
 * A stand-in for the machine's monitor on its API socket: it reads the request, and answers with `answer` written in
 * the pieces `cut` makes of it, each written by itself (a turn of the timers between them, so that each is read apart).
 */
async function monitor(answer: Uint8Array, cut: (bytes: Uint8Array) => Uint8Array[]): Promise<{ path: string; asked: Promise<string>; done: () => Promise<void> }> {
  const dir = await Deno.makeTempDir(), path = `${dir}/api.sock`, listener = Deno.listen({ transport: "unix", path });
  const asked = (async () => {
    const conn = await listener.accept();
    const got = new Uint8Array(4096), n = await conn.read(got);
    for (const piece of cut(answer)) {
      await conn.write(piece);
      await new Promise((r) => setTimeout(r, 0));
    }
    conn.close();
    return new TextDecoder().decode(got.subarray(0, n ?? 0));
  })();
  return { path, asked, done: async () => (listener.close(), await Deno.remove(dir, { recursive: true })) };
}

Deno.test("workspace: the monitor's answer is read whole however it comes, its head's end looked for in what came last: split anywhere, a byte at a time, and up to 256 KiB", async () => {
  const enc = new TextEncoder(), body = JSON.stringify({ memory_actual_size: 2147483648, config: { memory: { size: 2147483648 } } });
  const answer = enc.encode(`HTTP/1.1 200 \r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
  const end = new TextDecoder().decode(answer).indexOf("\r\n\r\n");
  // (cut at every place in and around the end of the head, so that "\r\n\r\n" comes in two pieces in every way)
  for (let at = end - 2; at <= end + 6; at++) {
    const m = await monitor(answer, (b) => [b.subarray(0, at), b.subarray(at)]);
    try {
      const got = await monitorApi(m.path, "GET", "vm.info");
      assertEquals([got.status, got.body], [200, body], `cut at ${at}`);
      assert((await m.asked).startsWith("GET /api/v1/vm.info HTTP/1.1\r\n"));
    } finally {
      await m.done();
    }
  }
  // a byte at a time
  const slow = await monitor(answer, (b) => Array.from(b, (_, i) => b.subarray(i, i + 1)));
  try {
    assertEquals(await monitorApi(slow.path, "GET", "vm.info"), { status: 200, body });
  } finally {
    await slow.done();
  }
  // an answer of a head of many lines and a body, 256 KiB in all, in pieces of 1 KiB; one byte more is none
  const big = (size: number) => {
    const lines = Array.from({ length: 2000 }, (_, i) => `X-Line-${i}: ${"v".repeat(40)}\r\n`).join(""), head = `HTTP/1.1 200 \r\n${lines}Content-Length: `;
    const fill = (n: number) => `${head}${n}\r\n\r\n${"b".repeat(n)}`;
    let n = size - fill(0).length;
    while (enc.encode(fill(n)).length > size) n--;
    return { bytes: enc.encode(fill(n)), n };
  };
  for (const [size, ok] of [[256 << 10, true], [(256 << 10) + 1, false]] as const) {
    const { bytes, n } = big(size);
    assertEquals(bytes.length, size);
    const m = await monitor(bytes, (b) => Array.from({ length: Math.ceil(b.length / 1024) }, (_, i) => b.subarray(i * 1024, (i + 1) * 1024)));
    try {
      const t0 = performance.now();
      const got = await monitorApi(m.path, "GET", "vm.info").then((r) => r, (e) => e as Error);
      if (ok) assert(!(got instanceof Error) && got.status === 200 && got.body === "b".repeat(n), `${size}: ${got instanceof Error ? got.message : got.status}`);
      else assertEquals(got instanceof Error && got.message, "its answer is larger than 256 KiB");
      assert(performance.now() - t0 < 4000, `read in ${Math.round(performance.now() - t0)} ms`);
    } finally {
      await m.done();
    }
  }
});
