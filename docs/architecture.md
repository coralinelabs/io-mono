# How a task moves through Io

This map follows the standard Linux VM setup. In [bare-metal mode](../src/door/workspace/bare-metal.ts), agent processes run under the host account without VM or separate Linux user isolation.

## From a browser to Cora

1. The [extension](../app/ext) hosts the client and its device keys. The [app](../app/src) turns input into messages. [Core](../src/core) defines the authenticated channel, [wire format](../src/core/wire.ts) and [rules for applying log entries](../src/core/log.ts).
2. The [relay](../src/relay) forwards encrypted traffic between a device and the box daemon. It can observe endpoints, timing and volume. The model provider separately receives the prompts and tools the harness sends.
3. The [box daemon](../src/box/box.ts) admits connections, stores the device and conversation logs and routes prompts to [agents](../src/box/agents.ts). The [dsh](../src/box/dsh.ts) and [ACP](../src/box/acp.ts) adapters translate harness events into [one interface](../src/box/harness.ts). Text deltas are live previews. Completed messages, steps and their outcomes go into the conversation log.
4. The [Door](../src/exec/door.ts) runs on the host and starts the [workspace](../src/door/workspace). Inside the VM, a [recipe](../harness/README.md) starts Cora’s harness. The [gateway](../src/net/gateway.ts) routes model requests using a workspace token and adds the provider credential outside the VM.

## Two different kinds of work

**A host command** starts with the [host tool](../src/inside/mcp.ts). The box records a request. The device presents the script for approval and signs the decision. Door independently checks the record and any applicable timed grant before execution. It signs the outcome. A line of text returned by an agent cannot authorize a host command.

**A delegated task** goes through [Delegations](../src/box/delegate.ts), which tracks the handle, progress, cancellation and result. [Tasks](../src/exec/tasks.ts) starts the [runner](../src/inside/agent.ts) under a helper’s Linux account. The account has its own home. Treat `/shared` as common to all helpers. Cora administers the guest, including those accounts.

[Studio](../src/exec/studio.ts) resolves each seat in the active team to a helper and model. Helpers can use their own login or a managed model with a token scoped to the run. A helper assigned a worker pool can submit subtasks through [MCP](../src/inside/sub-mcp.ts) or [io-subagent](../src/inside/io-subagent). The broker checks the parent run’s token, limits and handles. Pooled workers use stdio ACP and receive no delegation token.

## Where to test a change

| Behavior | Start with |
| --- | --- |
| Message validation and compatibility | [Wire](../test/wire_test.ts), [fixed vectors](../test/vectors) |
| Device approvals and host execution | [App model](../app/test/model_test.ts), [Door](../test/door_test.ts) |
| Harness events, session recovery and model limits | [dsh](../test/dsh_test.ts), [ACP](../test/acp_test.ts), [recipes](../test/recipe_test.ts) |
| Helper lifecycle and worker routing | [Agent](../test/agent_test.ts), [delegation](../test/delegate_test.ts), [Studio](../test/studio_test.ts), [workers](../test/studio_worker_test.ts) |

See [Contributing](../CONTRIBUTING.md) for the quick checks and [Build](../BUILD.md#tests) for Linux integration tests.
