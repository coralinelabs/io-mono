# Io Next

The preview at `next.<domain>` uses its own browser identity and a single Worker. The release extension owns the web path `/app/`. Next uses `/open/`. Both clients share the service and can change real workspace data.

## 0.4.0.11

This candidate adds host approval for new browsers to the v0.3.7 + Model Studio preview. The workspace remains on rules 5. The withdrawn chat, search and file changes from 0.4.0.7 through 0.4.0.9 remain out of the preview.

Keep the existing Next browser profile and extension folder. Follow `/extension/#changes` to reload the browser package in place. Update the computer too using the pinned command at `/extension/#computer`. Publishing the Worker only changes available downloads.

Choose **Connect this browser** in the new browser and enter your workspace address. Use `io connect` through a terminal, a trusted agent on the computer running Io, or Cora. Check the workspace, browser and six digits before approving. No second browser is required.

End any timed host or sudo access and let scripts started under that access finish before approval. With Cora, choose **Run once** for each command. Use `io pair` only for the first browser on a workspace with no devices, such as after address recovery.

## Release checks

Run from the repository root with the release prerequisites. An alternate deployment can be selected with `IO_DEPLOYMENT`.

```sh
deploy/next-cf/build.sh
python3 deploy/next-cf/verify.py
deploy/next-cf/deploy.sh --built --dry-run
```

Inspect the Next hostname, installer and package checksums. Publish with `deploy/next-cf/deploy.sh --built`. Check the live downloads against the build and compare stable downloads separately. The preview binds to the existing site and relay. It never deploys either one.
