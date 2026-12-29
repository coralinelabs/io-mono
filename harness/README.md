# Harness recipes

A **recipe** is a shell script that installs and starts a harness inside the sandbox. The door takes a read-only
copy when it starts and runs it with `sh /opt/io/harness.sh` and the environment described below. Io supplies
two recipes for the same pinned subset of DeepSeek Harness (dsh). The upstream executable and plugin code
come from npm. See DESIGN.md, “Supporting a harness without shipping it”, and SPEC.md §14.

A recipe:

- **says which protocol the daemon speaks to what it starts,** in a line of its own:
  `# io-protocol: acp` (the Agent Client Protocol, behind Io's bridge: `/opt/io/acp.ts -- <the agent's command>`),
  `# io-protocol: dsh` (the DeepSeek Harness's own API, `src/box/dsh.ts`), or
  `# io-protocol: echo` (it starts no harness: Io's stand-in answers, and the sandbox's files and terminal work);
- **says so if its harness asks no model of the box's** (Io's stand-in; a harness that brings its own model), in a
  line of its own, `# io-model: none`: Io starts every other recipe only once the box's model can be asked, and
  starts it again when that model changes; one with this line is started at once and is told of no model;
- **installs what it needs** when it is first run (the sandbox reaches the public internet through Io's gateway), and
  with `INSTALL_ONLY=1` does only that and ends (`demo/install-in-sandbox.ts` runs it so, ahead of time);
- **switches off a question tool the harness brings,** by the harness's own configuration, never by changing the
  harness: asked through that one, a question waits in a page of the harness's own, which nobody is shown. Io's
  tools (`ask`, `ask_secret`, `run_with_secret`, `secrets`; SPEC.md §13) are how the person's own agent asks;
- **never writes over what its agent keeps:** words of Io's it gives its agent are in a file of their own, which it
  may write anew at every start, and its agent's memory is in another, which it never writes once it is there (in
  `dsh.sh`: Io's words `~/.agents/AGENTS.md`, the memory `~/.dsh/AGENTS.md`; both are read into every new session);
- **has its harness ask the model with the whole list of tools** in every request, never with a change told in the
  conversation, which a model's server need not take: Io's tools change with its versions, and a session made before
  is asked with the list as it is now (in both dsh recipes: the model's entry without `toolUpdate` and
  `systemPromptUpdate`);
- **sizes its harness by the model its address serves,** never by what the harness assumes of a model: Io's runner
  says which model that is and the window it is served with, and the sizes that go with it (`agent.ts model`, below;
  SPEC.md §13), and the recipe gives its harness that model and those sizes, or keeps the harness's own where the
  address says nothing;
- **stays in the foreground and prints where its harness listens:** one line that holds
  `http://$SANDBOX_IP:<port>/…token=<token>`, on the sandbox's own loopback. The door takes the first such line. A
  recipe that has printed none after 15 minutes is ended and started again, like one that stopped.

It runs as the sandbox's root for the person's own agent (home `/root`, the projects in `/work`, the shared folder
`/shared`), and as the account `visits` for the agent that goes into other boxes' conversations (no privilege, a home
of its own in `$HOME`, the shared folder to read). What it is given:

| in its environment | what it is |
|---|---|
| `SANDBOX_IP` | the address to listen on |
| `IO_MODEL_URL`, `IO_MODEL_KEY` | the model as a sandbox has it: the gateway's address for it (the real address and its key stay outside the sandbox), and the word the gateway requires in the key's place (made at each start of the door, one for each network; a request for the model without it is refused). Not set when the box has no model. A recipe turns the two into whatever its harness reads, and passes the word on as the key: those names are the recipe's to know |
| `IO_MODEL_NAME` | the name of the model the person chose at its address (SPEC §18): Io's runner says that one (below), and a recipe asks for it by that name. Not set for a model the box was installed with |
| `IO_MODEL_TRIAL` | on a trial its deployment lends (SPEC §18): its tokens a day, which the recipe tells its agent. Not set otherwise |
| `IO_NAME` | the agent's name, if the box was given one |
| `IO_BOX`, `IO_TOKEN`, `IO_AGENT` | the person's own agent only: the socket of Io's tools (`/opt/io/mcp.ts` speaks MCP over it), its token, and the name the agent has there |
| `IO_ABROAD`, `IO_TOKEN` | the `visits` account only: the socket that leads to the shared folders of the boxes it visits, and its token |

and, as files: the runtime (`/opt/io/deno`), Io's tools as an MCP server (`/opt/io/mcp.ts`), the ACP bridge
(`/opt/io/acp.ts`), for the person's own agent the desktop's tool (`/opt/io/desktop.ts`, which reaches the
desktop at `/run/io-desktop/desktop.sock`), and Io's runner, which says what model the address serves:
`/opt/io/deno run --quiet --no-config --allow-net --allow-env=IO_MODEL_URL,IO_MODEL_KEY,IO_MODEL_NAME /opt/io/agent.ts model` prints
a line for each of `id`, `window`, `output`, `headroom`, `compact` and `input` that the address told (none, where it
told nothing). An ACP agent needs no configuration for Io's tools: Io attaches them to each session through ACP
itself (in the person's own agent's conversation, the desktop's tool too).

A recipe is a regular file of at most 256 KiB. The door reads it once when it starts, takes the protocol from the
bytes it read, and runs exactly those bytes, at the first start and at every restart: a recipe changed meanwhile is
taken at the door's next start (`io restart`).

A box is told its harness by name, for a recipe in this folder, or by the path of any other file:
`demo/box.sh start <box> dsh <relay>`, `IO_HARNESS=dsh` at the installer, `IO_VISITS=dsh-acp` for the `visits`
account. Which one an installer sets up when it is told none is its deployment's choice (`deploy/deployment.json`).

Here:

- `dsh.sh`: the DeepSeek Harness from npm, driven through its own API (workers, the direct line to one);
- `dsh-acp.sh`: the same harness behind ACP, as any ACP agent would be (Claude Code, Codex, Gemini CLI);
- `echo.sh`: none. For trying Io without a model.

## Verifying the bundled recipes

Both recipes use **dsh 0.4.0-rc.1** with **Node v24.24.0**. The [bootstrap](locked/setup.ts) selects the
dependencies needed by the web and ACP protocols from the [full lock](locked/package-lock.json) before
downloading packages. It adjusts the local bundle manifests and plugin lists to match. Each recipe starts
its verified Node and CLI by absolute path. Web and ACP both request a free port from the OS, so multiple
workspaces can share a loopback address.

The selection keeps API-key authentication, the web connection and file upload routes. It omits account
login, Pi AI, telemetry, the session log and plugin inventory sent to the model, and dsh's desktop computer
control patch. Both recipes disable model-generated session titles and the plugin manager. The web recipe
also removes the question, plugin manager and plugin market tools from the shipped agent presets. ACP has
no built-in question tool in this release.

Run `deno task audit` for a clean native install and signature check. Run
`IO_DSH_SMOKE=1 deno test -A test/dsh_smoke_test.ts` on an isolated host to exercise both protocols
with a local model, including a retry after a partial response. The test runs a real shell.

See [dependency checks and upgrades](../docs/supply-chain.md) for storage, omitted features of the standalone
dsh app and the release tests. A custom recipe controls its own dependencies.
