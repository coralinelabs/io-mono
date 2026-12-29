// The files window: a member lists, reads and writes the sandbox's files through the box; a write over a version that
// changed meanwhile is refused; a guest has the shared folder and nothing else. (The service runs here without a sandbox, on a temp folder.
// What the service itself promises of a file's text and of new files, asked directly: sandbox_test.ts.)
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { generate } from "../src/core/keys.ts";
import { memoryBox } from "./boxworld.ts";

async function serviceUrl(svc: Deno.ChildProcess): Promise<string> {
  const reader = svc.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`the files service stopped before listening (exit ${(await svc.status).code})`);
    text += value;
  }
  return text.match(/http\S+/)![0];
}

Deno.test({
  name: "files: list, read, write over the version read, refuse a stale write; a guest gets none of the sandbox's files but the shared folder",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const work = await Deno.makeTempDir();
    await Deno.writeTextFile(`${work}/notes.md`, "first");
    const svc = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--quiet",
        "--allow-net",
        "--allow-read",
        "--allow-write",
        new URL("../src/inside/files.ts", import.meta.url).pathname,
        "--port",
        "0",
      ],
      stdout: "piped",
    }).spawn();
    const url = await serviceUrl(svc);
    const w = await memoryBox(), { box, logs } = w;
    box.inside.at("files", url);
    const open = (me: Awaited<ReturnType<typeof generate>>, guest = false) => w.open(me, { guest });
    const device = await w.device();
    const c = await open(device);
    const list = await c.files("list", work) as { name: string }[];
    assertEquals(list.map((f) => f.name), ["notes.md"]);
    const f = await c.files("read", `${work}/notes.md`) as { text: string; rev: string };
    assertEquals(f.text, "first");
    await Deno.writeTextFile(`${work}/notes.md`, "the agent changed it"); // meanwhile, inside the sandbox
    await assertRejects(() => c.files("write", `${work}/notes.md`, "mine", f.rev), "changed since you read it");
    const now = await c.files("read", `${work}/notes.md`) as { rev: string };
    await c.files("write", `${work}/notes.md`, "mine", now.rev);
    assertEquals(await Deno.readTextFile(`${work}/notes.md`), "mine");
    // a save changes the file's text and nothing else: a script stays a script, a link stays a link, and a file
    // beside it is not touched, whatever its name
    await Deno.writeTextFile(`${work}/run.sh`, "#!/bin/sh\necho one\n", { mode: 0o755 });
    await Deno.writeTextFile(`${work}/run.sh.io-tmp`, "somebody's own file");
    await Deno.symlink(`${work}/run.sh`, `${work}/latest`);
    const script = await c.files("read", `${work}/latest`) as { text: string; rev: string };
    await c.files("write", `${work}/latest`, "#!/bin/sh\necho two\n", script.rev);
    assertEquals(await Deno.readTextFile(`${work}/run.sh`), "#!/bin/sh\necho two\n");
    assertEquals((await Deno.stat(`${work}/run.sh`)).mode! & 0o777, 0o755);
    assert((await Deno.lstat(`${work}/latest`)).isSymlink);
    assertEquals(await Deno.readTextFile(`${work}/run.sh.io-tmp`), "somebody's own file");
    assertEquals([...Deno.readDirSync(work)].filter((e) => e.name.endsWith(".tmp")).length, 0);
    // two saves over the same version: one lands, the other is told
    const sameRev = (await c.files("read", `${work}/notes.md`) as { rev: string }).rev;
    const both = await Promise.allSettled([
      c.files("write", `${work}/notes.md`, "one of two", sameRev),
      c.files("write", `${work}/notes.md`, "two of two", sameRev),
    ]);
    assertEquals(both.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    // a file too large to show is refused before it is read, and so is a save of that size
    await Deno.writeFile(`${work}/big.bin`, new Uint8Array(5 << 20));
    await assertRejects(() => c.files("read", `${work}/big.bin`), "too large");
    await assertRejects(() => c.files("read", work), "not a file");
    // a guest reaches none of these: of the sandbox's files it has the shared folder, which another service answers
    // for (what that service does for a guest, in a real sandbox: sandbox_test.ts)
    const friend = await generate();
    await c.invite({ id: (await generate()).id, key: friend.pub }, "scout");
    await new Promise((r) => setTimeout(r, 50));
    const g = await open(friend, true);
    await assertRejects(() => g.files("list", work), "a guest has the shared folder (/shared) and the conversation, nothing else");
    await assertRejects(() => g.files("read", `${work}/notes.md`), "a guest has the shared folder");
    await assertRejects(() => g.files("write", `${work}/planted.md`, "x"), "a guest has the shared folder");
    await assertRejects(() => g.files("list", "/shared"), "the shared folder's service is not running at the moment");
    assertEquals((await Deno.stat(`${work}/planted.md`).catch(() => null)), null);
    g.close();
    c.close();
    box.close();
    await logs.close();
    svc.kill();
    await svc.status;
  },
});

Deno.test({
  name: "files: an answer too large to carry is refused, and the device stays connected",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // a hostile files service (it lives in the sandbox): 20 MiB of JSON for one listing
    const svc = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      () => new Response(JSON.stringify(["x".repeat(20 << 20)])),
    );
    const w = await memoryBox(), { box, logs } = w;
    box.inside.at("files", `http://127.0.0.1:${svc.addr.port}/?token=x`);
    let closed = false;
    const c = await w.open(await w.device(), {}, { closed: () => closed = true });
    await assertRejects(() => c.files("list", "/work"), "too large");
    assert(!closed, "the device was cut off");
    c.close();
    box.close();
    await logs.close();
    await svc.shutdown();
  },
});

// A file that ends before the size it was said to have, each time and with no race: one of the kernel's, which says it
// has a page and gives a few characters. (Deno takes --allow-all to read those.)
const SHORT = "/sys/devices/system/cpu/online";
const short = Deno.build.os === "linux" && await new Deno.Command("sh", { args: ["-c", `[ "$(stat -c %s ${SHORT})" -gt "$(wc -c < ${SHORT})" ]`], stdout: "null", stderr: "null" }).output().then((o) => o.success, () => false);

Deno.test({
  name: "files: a file that is cut short while a piece of it is read is an error that says to download it again, never the last piece",
  ignore: !short,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const svc = new Deno.Command(Deno.execPath(), {
      args: ["run", "--quiet", "--allow-all", new URL("../src/inside/files.ts", import.meta.url).pathname, "--port", "0"],
      stdout: "piped",
    }).spawn();
    try {
      const at = new URL(await serviceUrl(svc));
      const r = await fetch(`${at.origin}/chunk?path=${SHORT}&offset=0&len=${1 << 20}`, { headers: { authorization: `Bearer ${at.searchParams.get("token")}` } });
      assertEquals([r.status, await r.text()], [409, "file changed while downloading: download it again"]);
    } finally {
      try {
        svc.kill();
      } catch { /* already exited */ }
      await svc.status;
    }
  },
});

async function unpackZip(buf: Uint8Array): Promise<Map<string, Uint8Array>> {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert(eocd >= 0, "zip missing EOCD");
  const total = dv.getUint16(eocd + 10, true);
  let cd = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const out = new Map<string, Uint8Array>();
  for (let i = 0; i < total; i++) {
    assertEquals(dv.getUint32(cd, true), 0x02014b50);
    const method = dv.getUint16(cd + 10, true);
    const compSize = dv.getUint32(cd + 20, true);
    const nameLen = dv.getUint16(cd + 28, true);
    const extraLen = dv.getUint16(cd + 30, true);
    const cmtLen = dv.getUint16(cd + 32, true);
    const localOff = dv.getUint32(cd + 42, true);
    const name = dec.decode(buf.subarray(cd + 46, cd + 46 + nameLen));
    cd += 46 + nameLen + extraLen + cmtLen;
    assertEquals(dv.getUint32(localOff, true), 0x04034b50);
    const lNameLen = dv.getUint16(localOff + 26, true);
    const lExtraLen = dv.getUint16(localOff + 28, true);
    const dataOff = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataOff, dataOff + compSize);
    if (method === 0) out.set(name, raw.slice());
    else if (method === 8) {
      const s = new Blob([raw as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      out.set(name, new Uint8Array(await new Response(s).arrayBuffer()));
    } else throw new Error(`unexpected zip method ${method}`);
  }
  return out;
}

function toB64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromB64(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

Deno.test({
  name: "files: chunked binary download, streaming folder zip, chunked binary upload, and guest restriction",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const work = await Deno.makeTempDir();
    // 4.5 MiB binary file (> 4 MiB read limit, contains non-UTF-8 bytes)
    const big = new Uint8Array((4 << 20) + 512 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 17) & 0xff;
    big[0] = 0x00;
    big[1] = 0xff;
    await Deno.writeFile(`${work}/big.bin`, big);
    // nested folder for zip: compressible text + precompressed png + skipped symlink
    await Deno.mkdir(`${work}/proj/sub`, { recursive: true });
    const readme = "# Canvas Econ\n\n" + "Microeconomics lecture notes.\n".repeat(40);
    const subJson = JSON.stringify({ chapter: 1, topics: ["supply", "demand", "elasticity"] }, null, 2);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1, 0xff, 0xfe, 0xaa]);
    await Deno.writeTextFile(`${work}/proj/readme.md`, readme);
    await Deno.writeTextFile(`${work}/proj/sub/data.json`, subJson);
    await Deno.writeFile(`${work}/proj/pic.png`, png);
    await Deno.symlink(`${work}/proj/readme.md`, `${work}/proj/link.md`);

    const svc = new Deno.Command(Deno.execPath(), {
      args: [
        "run", "--quiet", "--allow-net", "--allow-read", "--allow-write",
        new URL("../src/inside/files.ts", import.meta.url).pathname,
        "--port", "0", "--work", work,
      ],
      stdout: "piped",
    }).spawn();
    const url = await serviceUrl(svc);
    const w = await memoryBox(), { box, logs } = w;
    box.inside.at("files", url);
    const device = await w.device();
    const c = await w.open(device);

    // 1. Chunked binary download of >4 MiB file
    await assertRejects(() => c.files("read", `${work}/big.bin`), "too large");
    const dlParts: Uint8Array[] = [];
    let off = 0, dlRev: string | undefined;
    while (true) {
      const ch = await c.files("chunk", `${work}/big.bin`, undefined, dlRev, undefined, off, 1 << 20) as {
        data: string; size: number; offset: number; rev: string; done: boolean; name: string;
      };
      assertEquals(ch.size, big.length);
      assertEquals(ch.offset, off);
      assertEquals(ch.name, "big.bin");
      dlRev ??= ch.rev;
      const part = fromB64(ch.data);
      dlParts.push(part);
      off += part.length;
      if (ch.done) break;
    }
    const gotBig = new Uint8Array(off);
    let pos = 0;
    for (const p of dlParts) (gotBig.set(p, pos), pos += p.length);
    assertEquals(gotBig, big);
    // mid-download file change is detected
    await Deno.writeFile(`${work}/big.bin`, new Uint8Array([1, 2, 3]));
    await assertRejects(() => c.files("chunk", `${work}/big.bin`, undefined, dlRev, undefined, 0, 1024), "file changed while downloading");

    // 2. Streaming zip of nested folder (skips symlink, compresses text, stores png)
    const zipped = await c.files("zip", `${work}/proj`) as { zip: string; name: string; size: number; count: number; rev: string };
    assertEquals(zipped.name, "proj.zip");
    assertEquals(zipped.count, 3);
    assert(zipped.zip.startsWith("/zip/"));
    const zipParts: Uint8Array[] = [];
    let zOff = 0;
    while (true) {
      const ch = await c.files("chunk", zipped.zip, undefined, zipped.rev, undefined, zOff, 2048) as {
        data: string; size: number; rev: string; done: boolean;
      };
      const part = fromB64(ch.data);
      zipParts.push(part);
      zOff += part.length;
      if (ch.done) break;
    }
    const zipBytes = new Uint8Array(zOff);
    pos = 0;
    for (const p of zipParts) (zipBytes.set(p, pos), pos += p.length);
    const entries = await unpackZip(zipBytes);
    assertEquals([...entries.keys()].sort(), ["proj/pic.png", "proj/readme.md", "proj/sub/data.json"]);
    assertEquals(new TextDecoder().decode(entries.get("proj/readme.md")!), readme);
    assertEquals(new TextDecoder().decode(entries.get("proj/sub/data.json")!), subJson);
    assertEquals(entries.get("proj/pic.png")!, png);

    // 3. Multi-chunk binary upload + collision guard + single-chunk upload
    const payload = new Uint8Array(150_000);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 13 + 7) & 0xff;
    payload[0] = 0x89;
    payload[1] = 0x00;
    payload[2] = 0xff;
    const p1 = await c.files("put", `${work}/up/blob.bin`, toB64(payload.subarray(0, 60_000)), "", undefined, 0) as { rev: string };
    assert(p1.rev.length > 0 && p1.rev !== "done");
    const p2 = await c.files("put", `${work}/up/blob.bin`, toB64(payload.subarray(60_000, 120_000)), p1.rev, undefined, 60_000) as { rev: string };
    assertEquals(p2.rev, p1.rev);
    const p3 = await c.files("put", `${work}/up/blob.bin`, toB64(payload.subarray(120_000)), `${p1.rev}:final`, undefined, 120_000) as { rev: string };
    assertEquals(p3.rev, "done");
    assertEquals(await Deno.readFile(`${work}/up/blob.bin`), payload);
    // never silently overwrites an existing file
    await assertRejects(() => c.files("put", `${work}/up/blob.bin`, toB64(new Uint8Array([9, 9])), "final", undefined, 0), "destination already exists");
    // single-chunk atomic upload
    const tiny = new Uint8Array([0x00, 0x01, 0xff, 0xfe]);
    assertEquals(await c.files("put", `${work}/up/single.bin`, toB64(tiny), "final", undefined, 0), { rev: "done" });
    assertEquals(await Deno.readFile(`${work}/up/single.bin`), tiny);

    // 4. Guests cannot call chunk, zip, or put
    const friend = await generate();
    await c.invite({ id: (await generate()).id, key: friend.pub }, "scout");
    await new Promise((r) => setTimeout(r, 50));
    const g = await w.open(friend, { guest: true });
    await assertRejects(() => g.files("chunk", "/shared/a.bin", undefined, undefined, undefined, 0, 1024), "a guest has the conversation and the shared folder");
    await assertRejects(() => g.files("zip", "/shared"), "a guest has the conversation and the shared folder");
    await assertRejects(() => g.files("put", "/shared/a.bin", toB64(tiny), "final", undefined, 0), "a guest has the conversation and the shared folder");

    g.close();
    c.close();
    box.close();
    await logs.close();
    svc.kill();
    await svc.status;
    await Deno.remove(work, { recursive: true }).catch(() => {});
  },
});
