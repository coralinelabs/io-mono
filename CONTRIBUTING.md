# Contributing to Io

Start with the [architecture map](docs/architecture.md) to find the code and tests for a change. Please [report security issues privately](SECURITY.md).

## First checkout

Use Git and Deno 2.9.9. From the repository root, run

```sh
deno task check
deno task i18n:check
deno task test:fast
```

The first check downloads the dependencies pinned by the host and app lockfiles. Keep the same Deno cache for the fast suite. It runs offline without Deno permissions, model credentials, media, a browser or a VM. It skips type checking so you can rerun it while editing.

| While working on | Run |
| --- | --- |
| Host, protocol, harnesses, tests or site | `deno task check:host` |
| Browser app and extension | `deno task check:app` |
| Lint across both | `deno task lint` |
| App copy | Update the English, Russian and Chinese [catalogs](app/i18n) together. Run `deno test --config app/deno.json --allow-read app/test/coherence_test.ts`. |
| Website copy | Run `deno task i18n:sync`, translate pending entries and merge with `deno task i18n:apply <lang> <file>`. Verify with `deno task i18n:check`. |

[CI](.github/workflows/ci.yml) also runs Linux integration tests with local fixtures. Follow [the test instructions](BUILD.md#tests) for permissions, full-suite dependencies and the optional live demo.

## Send a change

- Branch from `main`. Describe the behavior you want to change and how to reproduce it. For a bug fix, include a regression test in [test](test) or [app/test](app/test).
- Keep the diff focused. Match nearby code and avoid unrelated formatting, generated outputs and lockfile churn. For dependency or harness changes, follow the [supply chain guide](docs/supply-chain.md).
- In the pull request, summarize the user-visible change and list the commands you ran, including any skipped checks. Call out changes to permissions, stored data, protocol compatibility or what leaves the workspace. Use synthetic fixtures and redact logs.
- Io's source uses [Apache-2.0](LICENSE). Submit work you have the right to contribute under that license. Document third-party code and assets in [THIRD_PARTY.md](THIRD_PARTY.md).
