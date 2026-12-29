# Reporting a security issue

Please keep vulnerability details out of public issues, pull requests, CI logs and screenshots. Use [GitHub’s private vulnerability report form](https://github.com/coralinelabs/io-mono/security/advisories/new) if available. If you cannot access it, open an issue asking the maintainers for a private reporting channel. Leave technical details out until you have one.

In the private report, include

- the commit or release, OS, browser, workspace mode and any relevant configuration
- the access required, what you expected Io to protect and what happened
- minimal steps to reproduce in a disposable setup with synthetic data
- any known workaround and a way to reach you for follow-up

Remove pairing links, setup notes, recovery codes, keys, tokens and personal data. Avoid sending whole transcripts, workspace images or browser profiles. Test only on systems and accounts you control or have permission to test.

Io is in pre-alpha. Especially useful reports concern device enrollment, host approvals, workspace isolation, helper access, credential handling, model routing or release integrity. See the [architecture map](docs/architecture.md) for these boundaries and the [supply chain guide](docs/supply-chain.md) for dependency and release checks.

## Automated read-only security audits

Maintainers and self-hosted CI runners with a local OpenAI-compatible security-tuned model (for example DeepSeek Harness with a local Cyber LoRA endpoint) can run read-only diff or full-tree audits via `deno task audit:cyber`:

```sh
IO_CYBER_URL=http://127.0.0.1:18000 deno task audit:cyber -- --mode diff --base main --fail-on high --out audit.md --json audit.json
```

The runner launches `dsh` in `--profile headless --permission-mode read-only --approval-policy never` with an isolated temporary `DSH_HOME`, parses `[Critical]`/`[High]`/`[Medium]`/`[Low]` findings, and exits non-zero when findings meet or exceed `--fail-on`. Keep audit reports containing unfixed vulnerability details out of public PR comments and logs.
