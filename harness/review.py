"""Review a dsh upgrade without installing it or writing to the checkout."""

import argparse
import base64
from collections import Counter
import difflib
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
import urllib.request

LOCKED = Path(__file__).resolve().parent / "locked"
CLI = "@deepseek-ai/dsh"
REGISTRY = "https://registry.npmjs.org/"
LIMIT = 16 << 20


def packages(directory):
    lock = json.loads((directory / "package-lock.json").read_text())
    result = lock["packages"]
    del result[""]
    for key, pkg in result.items():
        if not (re.fullmatch(r"https://registry\.npmjs\.org/[@\w./+-]+\.tgz", pkg.get("resolved", ""))
                and re.fullmatch(r"sha512-[A-Za-z0-9+/]{86}==", pkg.get("integrity", ""))):
            raise SystemExit(f"Unpinned or non-registry package {key!r}")
    return result


def profiles(graph):
    # Read the data files only. No extraction, plugin imports or YAML expression evaluation.
    files = {}
    for bundle in ("base", "web-app", "acp-app"):
        pkg = graph["node_modules/" + CLI + "-" + bundle]
        with urllib.request.urlopen(pkg["resolved"], timeout=30) as response:
            data = response.read(LIMIT + 1)
        if len(data) > LIMIT or "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode() != pkg["integrity"]:
            raise SystemExit(f"Unexpected bundle size or integrity for {bundle}")
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
            for item in archive:
                if item.size < 0 or item.offset_data + item.size > LIMIT:
                    raise SystemExit(f"Oversized bundle {bundle}")
                if item.name == "package/package.json" or item.name.endswith(".patch.yml"):
                    name = bundle + "/" + item.name.removeprefix("package/")
                    if not item.isfile() or name in files:
                        raise SystemExit(f"Unexpected archive member {name!r}")
                    text = archive.extractfile(item).read().decode()
                    if item.name == "package/package.json":
                        text = json.dumps(json.loads(text)["dsh"]["bundle"], indent=2)
                    files[name] = text.splitlines()
        if bundle + "/cordis.patch.yml" not in files:
            raise SystemExit(f"Review the new profile layout for {bundle}")
    return files


def review(args, temp):
    env = dict(HOME=str(temp), PATH=os.environ["PATH"], npm_config_registry=REGISTRY,
               npm_config_ignore_scripts="true", npm_config_update_notifier="false",
               npm_config_userconfig=os.devnull, npm_config_globalconfig=str(temp / "empty"))

    def npm(*cmd, check=True):
        return subprocess.run(["npm", *cmd], cwd=temp, env=env, check=check, timeout=180,
                              stdout=subprocess.PIPE, text=True).stdout

    restrictions = ["allow-" + source for source in ("git", "file", "directory", "remote")]
    env.update({"npm_config_" + k.replace("-", "_"): "none" for k in restrictions})
    defaults = npm("config", "get", *restrictions).splitlines()
    if not all(k + "=none" in defaults for k in restrictions):
        raise SystemExit("Use the npm distributed with Io's pinned Node to restrict dependency sources.")
    version = args.version or json.loads(npm("view", CLI, "dist-tags.latest", "--json"))
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:-[\w.-]+)?", version):
        raise SystemExit("Expected an exact dsh version")
    spec = json.loads((LOCKED / "package.json").read_text())
    print(f"dsh {spec['dependencies'][CLI]} -> {version} with Io's current overrides")
    spec["dependencies"][CLI] = version
    (temp / "package.json").write_text(json.dumps(spec))
    npm("install", "--package-lock-only", "--prefer-dedupe", "--ignore-scripts", "--no-audit", "--no-fund")
    old, new = packages(LOCKED), packages(temp)
    seen = {}
    for graph in (old, new):
        for path, pkg in graph.items():
            key = (path.split("node_modules/")[-1], pkg["version"])
            if seen.setdefault(key, pkg["integrity"]) != pkg["integrity"]:
                raise SystemExit(f"Integrity changed for the same package version {key!r}")
    print(f"Lock entries across all platforms  {len(old)} -> {len(new)}")
    for label, select in (
        ("External packages", lambda key, pkg: not key.startswith("@deepseek-ai/")),
        ("Install hooks", lambda key, pkg: pkg.get("hasInstallScript")),
    ):
        before, after = [{p.split("node_modules/")[-1] for p, pkg in graph.items()
                          if select(p.split("node_modules/")[-1], pkg)} for graph in (old, new)]
        print(label, f"{len(before)} -> {len(after)}")
        for sign, changed in [("+", after - before), ("-", before - after)]:
            if changed:
                print(sign, ", ".join(sorted(changed)))
    before, after = profiles(old), profiles(new)
    for name in sorted(before.keys() | after.keys()):
        if before.get(name) == after.get(name):
            continue
        print("Changed profile", name)
        if args.diff:
            diff = difflib.unified_diff(before.get(name, []), after.get(name, []),
                                        "locked/" + name, "candidate/" + name, lineterm="")
            for line in diff:
                print("".join(c if c.isprintable() else ascii(c)[1:-1] for c in line))
    report = json.loads(npm("audit", "--json", check=False))
    if "error" in report or "vulnerabilities" not in report:
        raise SystemExit("npm audit did not complete")
    issues = {v["url"]: v["name"] for item in report["vulnerabilities"].values()
              for v in item["via"] if isinstance(v, dict)}
    print(f"{len(issues)} distinct advisories", dict(Counter(issues.values())))
    for url, name in sorted(issues.items()):
        print(name, url)
    return int(bool(report["vulnerabilities"]))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version", nargs="?", help="exact version (default is npm's latest tag)")
    parser.add_argument("--diff", action="store_true", help="show changes to upstream profile files")
    args = parser.parse_args()
    try:
        with tempfile.TemporaryDirectory(prefix="io-review-") as directory:
            sys.exit(review(args, Path(directory)))
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, tarfile.TarError) as error:
        sys.exit(f"Review incomplete. {error}")
