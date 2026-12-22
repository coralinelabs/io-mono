# Io Next

The preview at `next.<domain>` uses its own browser identity and a single Worker. The release extension owns the web path `/app/`. Next uses `/open/`. Both clients share the service and can change real workspace data.

## 0.4.0.10

This candidate starts with v0.3.7 and adds Model Studio, its worker launch fixes and preview distribution. It replaces the withdrawn 0.4.0.7, 0.4.0.8 and 0.4.0.9 previews. Browser pairing and features outside Studio follow v0.3.7. The host approval command and preview chat, search and file changes have been removed.

Keep the existing Next browser profile and extension folder. Follow `/extension/#changes` to reload the browser package in place. To use Studio, update the computer too using the pinned command at `/extension/#computer`. Publishing the Worker only changes available downloads.

## Release checks

Run from the repository root with the release prerequisites. An alternate deployment can be selected with `IO_DEPLOYMENT`.

```sh
deploy/next-cf/build.sh
python3 deploy/next-cf/verify.py
deploy/next-cf/deploy.sh --built --dry-run
```

Inspect the Next hostname, installer and package checksums. Publish with `deploy/next-cf/deploy.sh --built`. Check the live downloads against the build and compare stable downloads separately. The preview binds to the existing site and relay. It never deploys either one.
