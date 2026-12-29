# Io

Io is coralinelabs’ open-source agent infrastructure. Cora works on a virtual computer you control and can give other agents a task, a folder and a place to run.

[![Io homepage showing Cora sending Neon six colors to build a color picker while keeping the original image private](docs/io-homepage.png)](https://coralinelabs.io/)

For example, ask Cora to build a color picker from a private photo. She can sample the photo, give a coding agent six hex values and a brief, then test the result against the original. The photo can stay in Cora’s project throughout.

In the standard VM, each helper runs as a separate Linux user. It receives the task and can read files its account has access to, including files in `/shared`. Treat that folder as shared with **all** helpers. Anything sent to an external agent or model is subject to that provider’s policies.

**Pre-alpha** · [Website](https://coralinelabs.io/) · [Releases](https://github.com/coralinelabs/io-mono/releases) · [Security](https://coralinelabs.io/cyber/) · [License](LICENSE)

## Start contributing

From the checkout root with Git and Deno 2.9.9 on your path, run

```sh
deno task check
deno task i18n:check
deno task test:fast
```

The first check caches locked dependencies. The fast suite then runs offline with no Deno permissions, model account or VM. See [Contributing](CONTRIBUTING.md) for focused checks, the [architecture map](docs/architecture.md) for a walkthrough and [Security](SECURITY.md) for private reporting.

## Why a browser extension?

Imagine you reviewed the code that encrypts your messages today. If Io ran as a webpage, tomorrow’s visit could load different code. Anyone who could change what the site serves could copy a message before it was encrypted, even over HTTPS.

Io runs the [client](app/src) and its encryption code from the [extension you install](app/ext). Web pages can’t read the extension’s private key storage. Changing our servers can’t silently replace the code in your installed copy.

You still trust your browser, device and each version you install. Get the Firefox or Chrome ZIP and its checksums from [GitHub Releases](https://github.com/coralinelabs/io-mono/releases). You can [rebuild that version](BUILD.md) and compare the bytes before [installing it](https://coralinelabs.io/extension/).

## Follow a task through Io

| Start here | What to look for |
| --- | --- |
| [App](app/src) and [browser extensions](app/ext) | Pair a device, send a prompt and review a request to run a command on the host. |
| [Protocol](src/core) and [test vectors](test/vectors) | Inspect how devices authenticate each other and encode messages. This snapshot uses revision 6. |
| [Relay](src/relay) and [Cloudflare Worker](deploy/relay-cf/worker.ts) | Follow a name lookup or an encrypted connection between a device and the workspace. |
| [Workspace](src/box) and [delegation](src/box/delegate.ts) | See what Cora hands off, which steps reach the conversation and what comes back. |
| [Agent accounts](src/inside/agent.ts) and [harness recipes](harness) | See how a helper gets its own account, process, environment and task directory. |
| [Host permissions](src/exec) and [virtual machines](src/door/workspace) | Inspect how Io checks authorizations and starts the workspace. |
| [Website](site) and [homepage assistant](deploy/welcome) | Review what the homepage sends to the model and how it handles prompt retention. |

The extension, relay, installer and site build together. The installer checks the runtime package hash and the extension checks the installer hash. See [how to reproduce the build](BUILD.md) and [what Io downloads and runs](docs/supply-chain.md).

## Try the delegation tests

As a non-root Linux user in a disposable checkout, run

```sh
deno test --allow-read --allow-write --allow-run --allow-env --allow-sys --allow-net \
  test/agent_test.ts test/delegate_test.ts
```

These tests use local programs and temporary files. They exercise a task, its transcript, cancellation and a follow-up without requiring model credentials. The [workspace demo](demo/real-agents.sh) goes further and uses a real model and a disposable VM. Read [the prerequisites](BUILD.md#workspace-demo) first.

## What’s included

This repository contains the Io clients, host services, agent integrations, both relay implementations, website and the code that connects Io to model providers. The hosted welcome model and its inference service, Ganymede, are separate. You can configure your own provider.

Io’s own source is licensed under [Apache 2.0](LICENSE). See [third-party notices](THIRD_PARTY.md) for dependencies, test data and credits. The build downloads separately licensed artwork, maps, icons and fonts listed in [media.json](media.json).
