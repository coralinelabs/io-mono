# What Io downloads and runs

To check a candidate release, use a clean checkout with Deno 2.9.9 and run `deno task audit`. This contacts the Deno and npm advisory services, downloads Node and the locked harness into a disposable directory, verifies the installed tree, and checks npm registry signatures. It needs network access, curl, tar with xz support and a few GiB of temporary space. It runs no agent and needs no provider key.

A passing audit means the services reported no matching known advisories at that time. Registry signatures authenticate the published package metadata. Neither check establishes that the publisher's code is safe. See [npm audit](https://docs.npmjs.com/cli/v11/commands/npm-audit/) and [Deno audit](https://docs.deno.com/runtime/reference/cli/audit/).

## Where the checks happen

| Input | How Io checks it | Where to review |
| --- | --- | --- |
| Extension and installer | Rebuild the ZIPs from a clean checkout. The extension pins the installer, which pins the Io package. | [Build instructions](../BUILD.md), [snapshot checksums](../release.sha256) |
| Deno | Setup checks the downloaded ZIP, the extracted executable and any executable it reuses. An explicit `IO_DENO` delegates that decision to the operator. | [Installer](../deploy/relay-cf/install.sh.in) |
| Cryptography packages | The app and host have frozen locks. The relay uses Deno's resolved modules. The privileged helper stages a matching lock and starts offline. | [App](../app/deno.lock), [host](../deno.lock), [helper](../src/exec/sudo.ts) |
| VM | Setup and repair check the monitor, firmware and original Debian image against the pins. Both the downloaded archive and unpacked disk have digests. A workspace's writable disk changes during use and is separate. | [VM pins](../tools/vm.pins), [downloader](../tools/vm-fetch.sh) |
| Node and the bundled harness recipes | The bootstrap checks the Node archive before unpacking it and runs the included npm with `ci --ignore-scripts`. The lock includes registry URLs and SHA-512 integrity values for transitive and optional packages. Each launch checks the full installation against a target-specific SHA-256 before using Node or dsh. | [Bootstrap](../harness/locked/setup.ts), [npm lock](../harness/locked/package-lock.json) |

## What the bundled dsh recipes install

Io tracks one upstream dsh release. Both recipes use the same installation per account. The full npm lock is a review input. The [bootstrap](../harness/locked/setup.ts) removes unused dependencies from the CLI, base and web bundles in memory, follows the remaining dependency, peer and optional edges, and checks the resulting lock and manifest against a separate digest **before any download**. npm chooses the optional binaries for that platform. The bootstrap updates those three local manifests and the two affected plugin lists. Upstream JavaScript, the ACP profile and the web presets stay intact.

The selection keeps the web API, ACP, model transport through Io's gateway, sessions, jobs, schedules, workers, attachments, Office tools and MCP. The web server still needs its static frontend and the upload plugin. The standalone dsh UI plugins, SDKs, alternate headless app, desktop pickers, Pi AI provider and telemetry exporters are outside the bundled recipes. Use a custom recipe if your own dsh configuration requires an omitted plugin or another application.

## Upgrading a workspace

The first launch of either bundled dsh recipe installs into a new private directory in that account's home. It ignores a previously installed global dsh and leaves the account's files and profile in place. The Linux x64 runtime with Node occupies about 572 MiB per active account, plus temporary space during installation. A previous runtime can coexist with it. Subsequent launches read that tree again and can verify it offline.

If verification fails, stop the workspace, investigate the reported path and move the affected runtime aside before retrying. An interrupted download can leave a temporary `.io-install-*` directory. After shutdown, an operator may remove obsolete `.io-harness-<digest>` directories once no installed version needs them. Keep `.dsh`, `.agents` and project files.

## Reviewing a dependency change

For dsh, start with a read-only comparison from the repository root. Put the Node and npm versions used for the release on `PATH` and use Python 3.10 or later.

```sh
python3 -I harness/review.py
python3 -I harness/review.py --diff 0.2.2-rc.3
```

The [review tool](../harness/review.py) defaults to npm's latest tag. The second command shows how to review an exact version. It resolves a **fresh** temporary lock with Io's overrides, so even checking the current version can reveal changes to indirect dependencies. It reports new external package names, install hooks, changes to the base, web and ACP profiles, and distinct npm advisories. Use `--diff` to read the changes to the profile files. It verifies the bundle archives against the lock before reading them. It runs no candidate code and changes no pins. A nonzero exit means findings from npm audit or an incomplete check.

Review new tools, native permissions, authentication, persistence and changes to model routing before running an upgrade. Profile diffs cannot detect behavior changes inside a plugin. In a disposable workspace, compare the tools sent to a test provider, follow-up turns, session recovery, worker steering, Stop with pending jobs and the ACP handshake against the previous version.

1. Review the upstream release and provenance. For Node, verify the signed checksum list with the [Node release keys](https://github.com/nodejs/release-keys) before changing the four archive pins. For Deno, check each platform ZIP against its published digest and hash the extracted executable separately.
2. For a harness change, edit [package.json](../harness/locked/package.json) in an isolated checkout. In a fresh directory with only that manifest, use the pinned Node distribution's npm to run `npm install --package-lock-only --prefer-dedupe --ignore-scripts --no-audit --no-fund`. Review the resulting full lock against the previous one before replacing it. Check publishers, overrides, integrity changes, optional binaries and lifecycle scripts. Review the selection rules against the new profiles.
3. From the repository root, run the [measurement tool](../harness/measure.ts) below. It makes a fresh installation per target, compares actual npm downloads with installed packages, checks advisories and signatures, and prints the selection and tree digests. It exits with an error on a mismatch and never updates pins. Compare independent measurements before updating the digests in the bootstrap. Review any change in package counts or exposed tools in the tests.
4. Run the audit and the opt-in [integration test](../test/dsh_smoke_test.ts) on each native target. The test starts real web and ACP sessions with a local model fixture and a disposable home. Use an isolated host because the test exercises shell access. To reuse a verified native installation offline, also set `IO_DSH_FIXTURE` to the absolute path of its runtime directory. Cross-platform installation alone cannot test another operating system's executables.
5. Run `deno task check`, the tests and the [release build](../BUILD.md). Review the final hashes before publishing.

```sh
deno run --no-config --no-lock --no-npm --no-remote --allow-read --allow-write --allow-run harness/measure.ts
deno task audit
IO_DSH_SMOKE=1 deno test -A test/dsh_smoke_test.ts
```

## Remaining trust

Use a fresh private `DENO_DIR` when producing releases. A frozen lock controls resolution and download integrity. An already populated cache, the host toolchain, deployment tools and the machine producing a release remain trusted. Comparing a download with a checksum from the same compromised account would offer little protection. Rebuild independently before installing sensitive deployments.

The guest desktop still installs packages from Debian's signed repositories on first use. The exact package set can change. Operator recipes, tools or plugins already installed in a profile, and software an agent subsequently installs are separate decisions. The default web presets omit the plugin installer. The agent still has shell access. File checks cannot protect a running process against an attacker who already controls its account or host.
