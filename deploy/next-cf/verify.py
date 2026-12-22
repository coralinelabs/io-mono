"""Check the actual packages, pages and route together before publishing Next."""
import hashlib
import json
import tarfile
from pathlib import Path
from zipfile import ZipFile


def require(ok, message):
    if not ok:
        raise SystemExit(message)


root = Path(__file__).resolve().parent
config = json.loads((root / "wrangler.deploy.json").read_text())
domain = config["vars"]["DOMAIN"]
preview = f"next.{domain}"
services = {s["binding"]: s["service"] for s in config["services"]}
require(config["name"] == services["PUBLIC_SITE"] + "-next", "Wrong preview Worker")
require(config["name"] != services["NAMES"], "Worker conflicts with relay")
require([r["pattern"] for r in config["routes"]] == [preview + "/*"], "Expected just the Next route")
require(not config["workers_dev"] and not config["preview_urls"], "Unexpected secondary hostname")
require(config["assets"]["directory"] == "./dist" and config["assets"]["run_worker_first"], "Unexpected assets")

home = root / "dist/home"
for page in ("", "app", "download", "extension", "recover"):
    text = (home / page / "index.html").read_text()
    require("{{" not in text and 'name="robots" content="noindex"' in text, f"Unfinished preview page {page}")
    require("../org/" not in text, f"Relative organization link in {page}")
    if page in ("app", "extension", "download"):
        require("Io Next" in text and "io-next-chrome.zip" in text, f"Missing preview handoff on {page}")
install = (home / "extension/index.html").read_text()
recover = (home / "recover/index.html").read_text()
installer_file, package_file = root / ".host/install.sh", root / ".host/io.tgz"
installer = hashlib.sha256(installer_file.read_bytes()).hexdigest()
archive = hashlib.sha256(package_file.read_bytes()).hexdigest()
require(config["vars"].get("HOST_INSTALLER") == installer and config["vars"].get("HOST_PACKAGE") == archive, "Host pins disagree")
releases = root / "dist/releases"
require({f.name for f in releases.iterdir()} == {installer + ".sh", archive + ".tgz"}, "Unexpected host assets")
for f in releases.iterdir():
    require(f.stem == hashlib.sha256(f.read_bytes()).hexdigest(), "Incorrect host asset checksum")
source = installer_file.read_text()
require("IO_SHA256=" + archive + " " in source, "Installer does not verify host archive")
require(f'PACKAGE_URL="https://{preview}/host/io/$IO_SHA256.tgz?name=$NAME"' in source, "Unexpected host archive URL")
require(f'[ "$RELAY" = "https://{domain}/relay" ]' in source, "Wrong workspace service")
require(f"https://{preview}/host/install/{installer}.sh" in install, "Wrong computer update command")
require(all(label in install for label in ('id="changes"', 'id="computer"', "Connect this browser", "io connect", "Check code")), "Missing browser handoff or update instructions")
require("Create a pairing link" not in install, "Obsolete pairing instructions")
require("io pair" in source and "io connect" in source and "pair | connect |" in source, "Missing installer commands")
require(f"https://{preview}/host/install/{installer}.sh" in recover and "io pair" in recover, "Wrong recovery instructions")
with tarfile.open(package_file) as host:
    require(host.getmember("./src/inside/io-subagent").mode & 0o100, "Worker command is not executable")
    modules = set(host.getnames())
    for module in ("src/core/log.ts", "src/core/client.ts", "src/core/setup.ts",
                   "src/core/connect.ts", "src/core/owner_enrollment.ts", "src/connect_cli.ts", "src/door/socket.ts",
                   "src/core/studio.ts", "src/exec/studio.ts", "src/box/delegate.ts", "src/exec/tasks.ts", "src/net/gateway.ts",
                   "src/inside/agent.ts", "src/inside/io-subagent", "src/inside/sub-mcp.ts", "src/inside/guest.ts", "harness/dsh-acp.sh", "harness/agents/managed.sh",
                   "src/box/box.ts", "src/exec/door.ts", "src/exec/sudo.ts", "src/exec/authority.ts", "src/main.ts", "demo/box.sh"):
        require("./" + module in modules, "Missing host module " + module)
        require(host.extractfile("./" + module).read() == (root.parent.parent / module).read_bytes(), "Stale host module " + module)
print("Host", installer, archive)
for browser in ("chrome", "firefox"):
    file = home / "extension" / f"io-{browser}.zip"
    digest = hashlib.sha256(file.read_bytes()).hexdigest()
    require(digest in install, f"Incorrect checksum for {browser}")
    with ZipFile(file) as package:
        require(package.testzip() is None, f"Corrupted {browser} package")
        manifest = json.loads(package.read("manifest.json"))
        require(manifest["name"] == "Io Next" and f"Io Next {manifest['version']}" in install, "Mismatched preview identity")
        require(manifest["content_scripts"][0]["matches"] == [f"https://{preview}/open*"], "Conflicting opener")
        require("127.0.0.1" not in manifest["content_security_policy"]["extension_pages"], "Found a test package")
        for name in ("app", "menu", "panel"):
            markup = package.read(f"{name}.html").decode()
            require("<title>Io Next</title>" in markup and "{{client}}" not in markup, f"Wrong title in {name}")
            if name != "app":
                require(">Io Next</b>" in markup and ">Open Io Next</button>" in markup, f"Wrong client in {name}")
        for name in ("app", "background", "side"):
            require(b"var __IO_NEXT__=true;" in package.read(f"{name}.js"), f"Wrong client flag in {name}")
        app = package.read("app.js").decode()
        background = package.read("background.js").decode()
        require("Model Studio" in app and "Model Studio" in install and "activateGraph" in background, "Missing Model Studio")
        require(installer in app and f"https://{domain}/relay" in app, "Wrong installer or relay")
        require("Connect this browser" in app and "io connect <<" in app and "Check code" in app and "io-connect1." in background,
                f"Missing browser handoff in {browser} package")
        scripts = app + background + package.read("side.js").decode() + package.read("app.css").decode()
        for marker in ("Create a pairing link", "#quote-selection", ".quick-look", "#search-results", ".outbox .turn", ".file-failure"):
            require(marker not in scripts, f"Withdrawn preview UI in {browser} package: {marker}")
        require("LICENSE" in package.namelist() and "licenses/webpqc-hqc.txt" in package.namelist(), "Missing notices")
        print(browser, manifest["version"], digest)
print("Preview checked", preview)
