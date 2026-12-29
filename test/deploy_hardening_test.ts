// Archive checks run without a browser, credentials or a deployed preview.
import { extractExtension } from "../deploy/smoke.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";

Deno.test("smoke validates the entire ZIP list and confines extraction to a fresh io-chrome", async () => {
  const temp = await Deno.makeTempDir();
  const out = temp + "/new";
  const entry = (name: string) => ({ name, data: new TextEncoder().encode(name) });
  try {
    const dir = await extractExtension(out, [entry("manifest.json"), entry("icons/16.png")]);
    assertEquals(await Deno.readTextFile(dir + "/icons/16.png"), "icons/16.png");
    for (const name of [
      "../escape", "dir/../../escape", "a/../b", "/absolute", out + "/escape", "C:/bad", "\\\\share\\bad",
      "a\\b", "a//b", "./a", "a/.", "..", "", "manifest.json", "a\0b",
    ]) {
      await assertRejects(() => extractExtension(out, [entry("manifest.json"), entry(name)]), "Unsafe or duplicate");
      assertEquals(await Deno.readTextFile(dir + "/icons/16.png"), "icons/16.png");
    }
    if (Deno.build.os !== "windows") {
      await Deno.remove(dir, { recursive: true });
      await Deno.mkdir(out + "/outside");
      await Deno.symlink(out + "/outside", dir);
      await extractExtension(out, [entry("index.html")]);
      assertEquals([...Deno.readDirSync(out + "/outside")], []);
    }
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});

Deno.test("Next verifies every host member, including generated files and files outside the required list", async () => {
  const script = String.raw`
from io import BytesIO
from pathlib import Path
import hashlib, runpy, tarfile
from unittest.mock import patch
verify = runpy.run_path("deploy/next-cf/verify.py")["verify_host"]
repo = Path.cwd()
def check(entries, reason):
    archive = BytesIO()
    with tarfile.open(fileobj=archive, mode="w:gz") as tar:
        for name, kind, content in entries:
            info = tarfile.TarInfo(name)
            info.type, info.size = kind, len(content)
            tar.addfile(info, BytesIO(content))
    archive.seek(0)
    try:
        verify(archive, repo)
    except SystemExit as e:
        assert str(e).startswith(reason), str(e)
    else:
        raise AssertionError("host archive accepted")
regular = tarfile.REGTYPE
ordinary = ("./deno.json", regular, (repo / "deno.json").read_bytes())
with patch.dict(verify.__globals__, launcher_files=lambda repo: {"tools/io-net": b"expected"}):
    for kind in (tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.CHRTYPE, tarfile.BLKTYPE, tarfile.FIFOTYPE):
        check([ordinary, ("./src/extra", kind, b"")], "Unsafe host entry")
    for path in ("/etc/passwd", "//root", "C:/bad", "src\\bad", "src/../a", "./../a", "src//a", "src/./a"):
        check([ordinary, (path, regular, b"")], "Unsafe host path")
    check([ordinary, ("deno.json", regular, b"")], "Duplicate host path")
    check([ordinary, ("./unknown", regular, b"")], "Unexpected host file")
    check([ordinary, ("./src/inside/files.ts", regular, b"stale")], "Stale host file")
    check([ordinary, ("./tools/io-net", regular, b"stale")], "Stale host file")
    check([ordinary, ("./tools/io-net", regular, b"expected")], "Missing host module")

# Mirror the package layout. Only the compiler is simulated, so this also checks
# the generated source and binary digest pairs without a static libc dependency.
def compile_launcher(args, *, cwd, check):
    assert args[:4] == ["cc", "-O2", "-static", "-o"] and cwd == repo and check
    args[4].write_bytes(args[5].encode())
archive = BytesIO()
with tarfile.open(fileobj=archive, mode="w:gz", compresslevel=1) as tar:
    tar.add(repo, arcname=".", recursive=False)
    for name in ("src", "demo/box.sh", "harness/agents/managed.sh", "harness/dsh-acp.sh", "deno.json"):
        tar.add(repo / name, arcname="./" + name, filter=lambda entry: None if "/lab/" in entry.name else entry)
    for name in ("tools/io-net", "tools/io-scope"):
        src = name + ".c"
        tar.add(repo / src, arcname="./" + src)
        binary = src.encode()
        digest = " ".join(hashlib.sha256(data).hexdigest() for data in ((repo / src).read_bytes(), binary))
        for path, data in ((name, binary), (name + ".sha256", (digest + "\n").encode())):
            info = tarfile.TarInfo("./" + path)
            info.size = len(data)
            tar.addfile(info, BytesIO(data))
archive.seek(0)
with patch("subprocess.run", side_effect=compile_launcher):
    verify(archive, repo)
`;
  const out = await new Deno.Command("python3", {
    args: ["-B", "-c", script], cwd: new URL("..", import.meta.url),
  }).output();
  assert(out.success, new TextDecoder().decode(out.stderr));
});
