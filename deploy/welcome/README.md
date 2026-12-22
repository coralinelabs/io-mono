# Homepage question origin

Run one process beside the local model router. It connects out to the homepage Worker over WSS. It opens no listener.
Keep `deploy/welcome/` and `site/io/answers.json` in the same relative locations. Restart the process when deploying
updated answers. Remove an older instance before starting another so they cannot displace each other.

Supply these variables from a private service environment file outside the checkout and site assets.

| Variable          | Value                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------ |
| `IO_WELCOME_URL`  | `wss://coralinelabs.io/ask/origin`                                                                     |
| `WELCOME_KEY`     | Shared with the homepage Worker only. Use a fresh random secret of at least 40 characters.             |
| `IO_QUESTION_DIR` | Absolute path to a persistent private directory with mode 0700, excluded from backups and site builds. |
| `IO_QUESTION_KEY` | A separate, origin-only 256-bit key in 64 lowercase hexadecimal characters.                            |

With those variables already loaded, run from the source root. Limit file permissions to the question directory. Use a
supervisor to restart on failure, including cleanup failures. The encrypted store expires records hourly while running
and at startup. Run a separate hourly timer for expiry during service downtime. It needs no key.

```sh
deno run --no-prompt --no-lock --allow-read="$IO_QUESTION_DIR" --allow-write="$IO_QUESTION_DIR" deploy/welcome/retention.ts "$IO_QUESTION_DIR"
```

Set the homepage Worker secret `WELCOME_KEY` to the same channel key. Never give the Worker the storage key.
Deploy both ends with the same guide and deploy/welcome/page.ts. Confirm the router serves Mistral 5 Nano
on the configured route. Update the model disclosure in the prompt, guide and Privacy if this changes.
Keep request and response bodies out of logs. The POST body contains the prompt, optional encrypted context
and a public scene ID, lighting, palette mode and six hex colors when loaded. Both ends validate the scene
fields. The origin supplies a description of the public example. No screen pixels, claimed address, app state,
tools or model credentials go to the model.

The tab holds the latest token in memory and drops it on New chat or reload. Each of the first three replies
returns the exchanges so far, sealed with AES-GCM under a random process key within a 4096 byte limit.
The fourth returns no token. The next prompt clears the visible thread and starts fresh. Tokens expire after
30 minutes of inactivity or a process restart. A 409 clears expired context and lets the visitor resend.
The model receives earlier turns in their original roles, the prompt, page details and relevant guide facts.
Long messages may be shortened to fit the token or stay below the 8 KiB router limit.
Only the current prompt goes to the separate abuse store. Only the Worker can attach a link from the guide.

The homepage shares at most two inference slots. Slow or failed replies reduce this to one until a fast reply
restores both. Up to eight prompts can wait in memory for 3.5 seconds, one queued per network. Networks that
have sent fewer prompts today go first. After two seconds the oldest requests take priority. A new visitor can
displace a heavier user from a full queue. Only prompts dispatched to the origin count. There is no daily cutoff.
The minute backstops are 30 per IPv4 address or IPv6 /64 and 180 total. The daily network code resets at midnight
UTC. These counters and slots are separate from in-app scheduling.

Questions are sealed with AES-256-GCM using a random 12-byte nonce at the beginning of each file, the basename
as UTF-8 associated data and a 16-byte tag at the end. Preserve file names during any authorized processing
and keep the same deletion deadline on any copies.

```sh
deno run --no-prompt --no-lock \
  --allow-env=IO_WELCOME_URL,WELCOME_KEY,IO_QUESTION_DIR,IO_QUESTION_KEY \
  --allow-net=coralinelabs.io:443,127.0.0.1:18000 \
  --allow-read="$IO_QUESTION_DIR" --allow-write="$IO_QUESTION_DIR" \
  deploy/welcome/origin.ts
```

The default tests require no secrets or network. The optional smoke test sends synthetic prompts and a follow-up to the local
router without connecting to the Worker or writing to the question store. The router can still collect its normal usage
metadata and use prefix caching.

```sh
deno test --no-lock deploy/welcome/origin_test.ts
deno test --no-lock --allow-net=127.0.0.1:18000 deploy/welcome/origin_test.ts -- --live
```
