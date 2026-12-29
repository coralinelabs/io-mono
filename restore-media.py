#!/usr/bin/env python3
"""Reassemble pinned build inputs. Keep this source tree separate from its media."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import re
import urllib.request
import zipfile

HERE = Path(__file__).resolve().parent
SITE = "https://coralinelabs.io/"
ZIP = "extension/io-firefox.zip"


def read(stream, limit):
    with stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise SystemExit("Unexpectedly large resource")
    return data


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    options = parser.add_mutually_exclusive_group(required=True)
    options.add_argument("--from-tree", type=Path, help="Matching original source root")
    options.add_argument("--from-home", type=Path, help="Matching built site home directory")
    options.add_argument("--download", action="store_true", help="Get current media from coralinelabs.io")
    args = parser.parse_args()

    def fetch(name, limit):
        if args.from_home:
            return read((args.from_home / name).open("rb"), limit)
        if not args.download:
            raise SystemExit("No download source selected")
        return read(urllib.request.urlopen(SITE + name, timeout=45), limit)

    pins = json.loads((HERE / "media.json").read_text())
    pending = {}
    package = None
    for name, info in pins.items():
        if not re.fullmatch(
            r"(?:app/(?:ext/icons/|places/|fonts/)?|site/io/(?:img|places|fonts)/)[a-z0-9_-]+\."
            r"(?:woff2|png|webp|mp4|webm|svg|json|geojson)", name
        ):
            raise SystemExit(f"Unexpected path {name}")
        size = info["bytes"]
        destination = HERE / name
        if destination.resolve() != destination:
            raise SystemExit(f"Refusing symlink at {name}")
        existing = destination.exists()
        if existing:
            data = read(destination.open("rb"), size)
        elif args.from_tree:
            data = read((args.from_tree / name).open("rb"), size)
        elif args.download and name.startswith("site/io/fonts/"):
            # Keep website-only subsets out of browser packages. The same pins apply offline.
            source = info["source"]
            if not re.fullmatch(r"https://fonts\.gstatic\.com/s/[a-z0-9]+/v[0-9]+/[a-zA-Z0-9_-]+\.woff2", source):
                raise SystemExit(f"Unexpected font source for {name}")
            data = read(urllib.request.urlopen(source, timeout=45), size)
        elif name.startswith("site/io/"):
            data = fetch(name.removeprefix("site/io/"), size)
        else:
            if package is None:
                package = zipfile.ZipFile(io.BytesIO(fetch(ZIP, 32 << 20)))
            member = name.removeprefix("app/").replace("ext/icons/", "icons/")
            data = read(package.open(member), size)

        if len(data) != size or hashlib.sha256(data).hexdigest() != info["sha256"]:
            raise SystemExit(f"Media mismatch in {name}. Use a matching local build or tree.")
        if not existing:
            pending[destination] = data

    # Only write once all pins pass. Never overwrite local files.
    for path, data in pending.items():
        path.parent.mkdir(exist_ok=True, parents=True)
        with path.open("xb") as f:
            f.write(data)
    print(f"Verified {len(pins)} files, restored {len(pending)}")


if __name__ == "__main__":
    main()
