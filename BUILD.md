# Build and verify Io

Use a clean Linux x86-64 checkout. The reference build used Deno 2.9.9, GCC 15.2.0 with static libc, GNU tar 1.35, gzip, GNU coreutils and Python 3.14.4. Python 3.11 or later works for media restoration. Put `deno`, `git` and `cc` on your path. The first build needs network access for locked dependencies and media. Building does not deploy the service, install the extension or require an inference account.

## Check dependencies

Run `deno task audit` before making a release. The [supply chain guide](docs/supply-chain.md) explains the online checks, the per-platform runtime hashes and what remains trusted. For self-hosted security reviews against a local `dsh` / Cyber LoRA endpoint, `deno task audit:cyber -- --help` runs a read-only diff or full-tree audit with CI-friendly exit codes. Use a fresh private `DENO_DIR` for the release build. On Linux ARM64, installation builds the two static launchers from the package's C sources and requires a C compiler and static libc.

## Verify a browser download

Pick the [GitHub release](https://github.com/coralinelabs/io-mono/releases) that matches the version on the download page. Save `SHA256SUMS` alongside the unopened `io-firefox.zip` or `io-chrome.zip`. Compare the digest for that filename before installing. For example, for Firefox on Linux run `sha256sum io-firefox.zip`, on macOS run `shasum -a 256 io-firefox.zip`, or in PowerShell run `Get-FileHash io-firefox.zip -Algorithm SHA256`.

Matching a digest confirms that you have the same bytes as the reference you used. A checksum served alongside a file can change with it. To check what went into the ZIP, review the source at the release tag and rebuild from that tag using the instructions below.

## Reproduce the hosted packages

Run from the repository root with the default [deployment settings](deploy/deployment.json).

```sh
python3 restore-media.py --download
deploy/site-cf/build.sh
sha256sum -c release.sha256
```

[restore-media.py](restore-media.py) downloads the website assets and extracts pinned media from the Firefox ZIP. It checks every length and SHA-256 digest before writing missing files. The site’s Cyrillic font subsets come from the pinned Google Fonts URLs in [media.json](media.json). Browsers load the fonts from Io’s own origin. The restore script never executes the downloaded extension. If the hosted files have changed, use `--from-home /path/to/matching/dist/home` or `--from-tree /path/to/matching/checkout` instead. A matching home includes `extension/io-firefox.zip`. Keep a local copy if you need to reproduce this revision later.

[release.sha256](release.sha256) records the runtime, installer and both extensions for this snapshot. A different compiler, static library or Deno version can change those hashes. Check the first differing artifact in build order. The scripts to inspect are [runtime and installer](deploy/relay-cf/build-package.sh), [extensions](app/build.ts) and [website](site/build.ts).

Compare a download directly with the corresponding rebuilt ZIP, for example with `cmp ~/Downloads/io-firefox.zip deploy/site-cf/dist/home/extension/io-firefox.zip`. A successful comparison produces no output. If the files differ, check the tag and build environment before installing.

To inspect the site locally, run

```sh
deno run --allow-net=127.0.0.1 --allow-read=deploy deploy/site-cf/serve.ts
```

Open [the local preview](http://127.0.0.1:8790/). The preview serves the site and downloads. It does not start a relay or connect the homepage assistant to an inference service.

## Tests

### Quick checks

Run these from the repository root. Only Deno and Git are needed. The first check populates Deno's cache from the frozen locks. After that, `test:fast` runs a subset of host and app tests offline without Deno permissions or another type check.

```sh
deno task check
deno task i18n:check
deno task test:fast
```

For shorter feedback while editing, `deno task check:host`, `deno task check:app` and `deno task lint` run the individual parts of `check`.

### Linux integration

Run as a non-root user in a disposable checkout with no operator credentials. These tests start loopback listeners and subprocesses and write to temporary directories. Use a short path for `TMPDIR`, such as `/tmp`, so Unix sockets fit. Clear HTTP and SOCKS proxy variables in the test shell for direct WebSocket connections.

After the quick checks, reproduce the [CI](.github/workflows/ci.yml) integration tests with local stand-ins for agents and providers. They need neither media downloads nor a VM.

```sh
deno test --parallel --cached-only --allow-read --allow-write --allow-run --allow-env --allow-sys --allow-net \
  test/dsh_test.ts test/acp_test.ts test/recipe_test.ts test/agent_test.ts \
  test/studio_test.ts test/studio_worker_test.ts test/delegate_test.ts test/runtime_hardening_test.ts
deno test --config app/deno.json --cached-only --allow-read --allow-env app/test/coherence_test.ts app/test/model_test.ts
```

### Full suite

Restore the media for the site and extension tests, and build the static launchers if you haven't already.

```sh
python3 restore-media.py --download
cc -O2 -static -o tools/io-scope tools/io-scope.c
cc -O2 -static -o tools/io-net tools/io-net.c
deno test deploy/welcome/origin_test.ts
deno task test
```

The deployment tests use stand-ins for hosted services and overwrite ignored build outputs. Run the build again afterwards. Some tests need Linux namespaces, bubblewrap, iproute2, nftables or a VM. The suite reports skipped cases as ignored. The optional live origin test is described in [the homepage service guide](deploy/welcome/README.md).

## Workspace demo

[demo/real-agents.sh](demo/real-agents.sh) runs Cora against a model you specify and asks her to delegate to three fixture programs using ACP, events and plain text. It installs the harness in the guest, makes requests to the provider and writes a local transcript under `data/`. Model usage can cost money. Use a disposable account, test data and a machine where you have permission to run virtual machines.

Use Linux 6.12 or newer with working KVM access, bubblewrap, iproute2, nftables, e2fsprogs, a static C compiler and the tools listed in [the VM downloader](tools/vm-fetch.sh). Check the [VM inputs](tools/vm.pins) before downloading. Configure `IO_MODEL_URL` in your shell for an OpenAI-compatible endpoint, and supply `IO_MODEL_KEY` privately if the provider requires it.

```sh
tools/vm-fetch.sh vm
demo/real-agents.sh
```

## Build for another operator

The default configuration targets the live service. Use a separate configuration for a fork. This example builds both sites and the extensions for reserved example domains. It omits the built-in model trial and Cloudflare deployment configuration.

```sh
IO_DEPLOYMENT="$PWD/deploy/example.json" deploy/site-cf/build.sh
```

The site build needs both a service domain and an organization domain. See [deployment.ts](deploy/deployment.ts) for validation and Worker settings. The homepage assistant has a separate [origin](deploy/welcome/origin.ts) and requires an operator’s own model routing, credentials, disclosures and retention setup. Review the [installer](deploy/relay-cf/install.sh.in) and the [distribution notices](THIRD_PARTY.md#distribution) before packaging a fork. Keep deployment credentials outside the repository.

Some comments refer to numbered sections in earlier design documents. Those references are historical. The implementation, fixtures and tests in this checkout are the reference for this revision.
