# Harness recipes

A recipe is a shell script that installs and starts an agent harness in the workspace. Select it by name, such as `IO_HARNESS=dsh` at install time, or by file path. The [deployment](../deploy/deployment.json) sets the default. `IO_VISITS=dsh-acp` selects a separate recipe for the account that visits other conversations.

| Recipe | How Io connects |
| --- | --- |
| [dsh.sh](dsh.sh) | Cora’s default. The [Web adapter](../src/box/dsh.ts) uses dsh RPC and WebSocket streams for sessions, jobs and workers. |
| [dsh-acp.sh](dsh-acp.sh) | The [ACP adapter](../src/box/acp.ts) reaches dsh through the [stdio bridge](../src/inside/acp.ts). Pooled workers use the same recipe with `--worker` over stdio directly. |
| [echo.sh](echo.sh) | Io supplies a stand-in for testing files and the terminal without a model. |

## Cora’s Web session

- `/plan <task>` asks Cora to investigate without making changes and present the plan in chat. Feedback goes through Io’s `ask` card. The recipe disables dsh’s native question service so a review cannot wait on an unseen Web page. Approval leaves plan mode active. Send `/plan off` before asking for implementation.
- `/goal` shows status. Set an objective with `/goal <text>`, change it with `/goal edit <text>` or use `/goal pause`, `/goal resume` and `/goal clear`.
- `/compact` requests a summary now. Automatic compaction uses the served context window. `/clear` starts a new session and leaves earlier chat visible.

The Web recipe refreshes Io’s instructions in `~/.agents/AGENTS.md` on startup. Keep agent memory in `~/.dsh/AGENTS.md`. The recipe generates `~/.dsh/cordis.patch.yml` at each start, so make persistent configuration changes in the recipe.

## Model discovery and compaction

Both recipes use [agent.ts](../src/inside/agent.ts) to discover the selected model. To inspect the same metadata inside the workspace with the recipe environment, run

```sh
/opt/io/deno run --quiet --no-config --allow-net \
  --allow-env=IO_MODEL_URL,IO_MODEL_KEY,IO_MODEL_NAME /opt/io/agent.ts model
```

The runner reports the model’s `id` and `input` modalities. If the server gives a window, it also reports `window`, `output`, `headroom`, `compact`, `compact_ratio` and `summary_max`. An unlisted model never inherits another model’s limits.

The global `compaction-basic` plugin and each rewritten Web preset use `auto: true` and the same three limits. Output is at most a quarter of the window and headroom an eighth, each capped at 65,536 tokens. The provider can further cap output. The trigger reserves both output and headroom and never exceeds 80% of the window. A summary uses at most the smaller of headroom and output.

| Window | Output cap | thresholdRatio | headroomTokens | Summary maxTokens |
| ---: | ---: | ---: | ---: | ---: |
| 32,768 | 8,192 | 0.625 | 4,096 | 4,096 |
| 131,072 | 32,768 | 0.625 | 16,384 | 16,384 |
| 262,144 | 65,536 | 0.625 | 32,768 | 32,768 |
| 1,048,576 | 65,536 | 0.8 | 65,536 | 65,536 |
| 1,048,576 | 8,192 | 0.8 | 65,536 | 8,192 |

## Isolated helpers

In a standard VM, Cora runs as `cora` with guest administration rights. Each installed helper has a separate Linux account and home. Put files for helpers in `/shared`, which **all** helpers can access. Cora’s own projects live in `/work`.

Use `io-agent` **inside the VM** to create a helper and run its installer as that account. For example, these commands register a local text fixture that echoes its assigned task.

```sh
io-agent add reviewer
io-agent run reviewer -- id
io-agent set reviewer --own-login --protocol text -- /bin/cat
io-agent list
```

For a real CLI, choose `--own-login` for a helper logged into its provider or `--managed-model` for a CLI that supports a model assigned in Studio. Pick its protocol (`acp`, `events` or `text`) and use the `delegate` tool to assign a task. ACP follow-ups prefer `session/resume` when advertised and support legacy `session/load`.

When Studio assigns a worker pool, ACP helpers get scoped [MCP tools](../src/inside/sub-mcp.ts). Text and events helpers can run `io-subagent spawn --cwd /shared --wait 30 "Review the diff"`, then use `wait`, `status` or `stop` with the returned handle. Waits are bounded at 45 seconds. Workers cannot delegate further. See the [task flow](../docs/architecture.md).

## Writing a recipe

The [recipe reader](../src/door/recipe.ts) accepts a regular file up to 256 KiB. Door stages the bytes it read and runs `sh /opt/io/harness.sh` for Cora. Restart Io to pick up edits.

1. Declare one protocol on a line of its own, using `# io-protocol: acp`, `# io-protocol: dsh` or `# io-protocol: echo`. Add `# io-model: none` on its own line if the recipe needs no model from Io. Other recipes start when a model is available and restart when it changes.
2. Install dependencies on first launch. Honor `INSTALL_ONLY=1` by exiting after setup. Keep setup separate from user memory.
3. Route questions through Io. An ACP harness receives its MCP servers at session start. The Web recipe configures `/opt/io/mcp.ts` and, in a VM, `/opt/io/desktop.ts`. Send the current system prompt and full tool list on each request so resumed sessions see updated tools.
4. For dsh or ACP, stay in the foreground and print the bound URL once, including `http://$SANDBOX_IP:<port>/…token=<token>`. Door uses the first matching line and restarts a process that fails to announce a URL within 15 minutes. Keep this line private.

| Environment | Meaning |
| --- | --- |
| `SANDBOX_IP` | Address to bind inside the workspace |
| `IO_MODEL_URL`, `IO_MODEL_KEY` | Gateway URL and token to pass to the model client. The provider credential stays outside the workspace. |
| `IO_MODEL_NAME`, `IO_MODEL_ADDRESS` | Optional model selection and display address. Use the gateway URL for requests. |
| `IO_MODEL_TRIAL`, `IO_MODEL_TRIAL_BY` | Optional daily trial allowance and lender |
| `IO_NAME` | Optional name for Cora |
| `IO_BOX`, `IO_TOKEN`, `IO_AGENT` | Cora’s tool socket, token and agent name |
| `IO_ABROAD` | Shared-folder socket for the unprivileged `visits` account. ACP attaches a token per visit. |

## Verifying the bundled recipes

Both dsh recipes use **dsh 0.4.0-rc.1** with **Node v24.24.0**. The [bootstrap](locked/setup.ts) selects the dependencies needed by the Web and ACP protocols from the [full lock](locked/package-lock.json) before downloading packages. It adjusts the local bundle manifests and plugin lists. Each recipe starts verified Node and the CLI by absolute path. The Web and ACP listeners request a free port from the OS.

The selection keeps API-key authentication, the Web connection and file uploads. It omits account login, Pi AI, telemetry, the session log and plugin inventory sent to the model, and dsh’s desktop computer control patch. Both recipes disable model-generated session titles and the plugin manager. The Web recipe removes the question, plugin manager and plugin market tools from the presets. ACP has no built-in question tool in this release.

Run the [Linux integration tests](../BUILD.md#linux-integration) to check generated configuration and exercise the adapters with local fixtures. Run `deno task audit` for an online install and signature check. On an isolated host, `IO_DSH_SMOKE=1 deno test -A test/dsh_smoke_test.ts` exercises both protocols against a local model fixture, including retry after a partial response. This test runs a real shell.

See [dependency checks and upgrades](../docs/supply-chain.md) for storage, omitted features and release tests. A custom recipe controls its own dependencies.
