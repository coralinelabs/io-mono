import { formatSize } from "./files.ts";
import { t } from "./i18n.ts";
import { ICON } from "./icons.ts";
import { el, html } from "./page.ts";
import { esc, extOf } from "./text.ts";

interface Attachment {
  name: string;
  size: number;
  bytes: Uint8Array;
  thumb?: string;
  mime: string;
}

type Preview =
  | { kind: "image"; url: string }
  | { kind: "audio" }
  | { kind: "text"; text: string; truncated: boolean }
  | { kind: "file"; reason: string };

const MAX_TEXT = 16 * 1024, MAX_AUDIO = 2 << 20;

export function isAudioAttachment({ name, mime }: Pick<Attachment, "name" | "mime">): boolean {
  return /^audio\//i.test(mime) || /^(wav|mp3|aac|m4a|flac|ogg|oga|opus|weba)$/.test(extOf(name));
}

/** Only the composer's existing raster thumbnails become image sources. Even
 * HTML and scripts are inert text, and unknown binary formats stay metadata. */
export function attachmentContent(file: Attachment): Preview {
  const { bytes, thumb, name } = file;
  const ext = extOf(name), mime = file.mime.toLowerCase().split(";", 1)[0];
  if (!bytes.length) return { kind: "file", reason: t("This file is empty.") };
  if (thumb && /^data:image\/(?:png|jpeg|webp|gif|avif);base64,[A-Za-z0-9+/]+={0,2}$/i.test(thumb)) return { kind: "image", url: thumb };
  if (isAudioAttachment(file)) {
    return bytes.length > MAX_AUDIO || file.size > MAX_AUDIO
      ? { kind: "file", reason: t("Audio previews are limited to 2 MB.") }
      : { kind: "audio" };
  }
  if (mime.startsWith("text/") || /^(txt|md|markdown|html?|css|csv|tsv|log|[mc]?[jt]sx?|xml|json|ya?ml|toml|py|rs|go|sh|sql)$/.test(ext)) {
    const truncated = bytes.length > MAX_TEXT;
    try {
      // Incomplete UTF-8 at the preview boundary is left in the decoder.
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, MAX_TEXT), { stream: truncated });
      // Exclude binary controls, keeping tabs and line breaks in plain text.
      if (!/[^\t\n\r\P{Cc}]/u.test(text)) return { kind: "text", text, truncated };
    } catch { /* Non-UTF-8 attachments can still be sent unchanged. */ }
  }
  return { kind: "file", reason: t("Preview unavailable.") };
}

type Playback = "idle" | "loading" | "playing" | "error";

/** A fresh context belongs to one explicit press. Closing it also invalidates
 * any pending decode, so a previous preview can never start playing later. */
export function localPlayback(update: (state: Playback) => void, create = () => new AudioContext()) {
  let context: AudioContext | undefined, source: AudioBufferSourceNode | undefined;
  function stop() {
    const old = context;
    context = undefined;
    if (source) {
      source.onended = null;
      source.stop();
      source.disconnect();
      source = undefined;
    }
    if (old) {
      void old.close().catch(() => {});
      update("idle");
    }
  }
  async function toggle(bytes: Uint8Array) {
    if (context) return stop();
    if (bytes.length > MAX_AUDIO) return update("error");
    let next: AudioContext | undefined;
    try {
      context = next = create();
      update("loading");
      // decodeAudioData detaches its argument. Keep the draft's bytes intact.
      const [buffer] = await Promise.all([next.decodeAudioData(bytes.slice().buffer), next.resume()]);
      if (context !== next) return;
      const node = next.createBufferSource();
      node.buffer = buffer;
      node.connect(next.destination);
      node.onended = () => { if (source === node) stop(); };
      node.start();
      source = node;
      update("playing");
    } catch {
      if (context !== next) return;
      stop();
      update("error");
    }
  }
  return { toggle, stop };
}

export function createAttachmentPreview() {
  const dialog = el(`<dialog id="attachment-preview" aria-labelledby="attachment-name" aria-describedby="attachment-format">
    <header><div><h2 id="attachment-name" dir="auto"></h2><small id="attachment-format"></small></div>
    <button class="attachment-close" type="button" autofocus aria-label="${esc(t("Close"))}">${ICON.x}</button></header>
    <div class="attachment-body"></div><p class="attachment-status" role="status" hidden></p>
  </dialog>`) as HTMLDialogElement;
  const title = dialog.querySelector("h2")!, format = dialog.querySelector("small")!;
  const body = dialog.querySelector<HTMLElement>(".attachment-body")!;
  const status = dialog.querySelector<HTMLElement>(".attachment-status")!;
  document.body.append(dialog);
  function note(text: string) {
    status.hidden = !text;
    status.textContent = text;
  }
  const audio = localPlayback((state) => {
    const button = body.querySelector("button");
    if (!button) return;
    const active = state === "playing" || state === "loading";
    button.dataset.state = active ? state : "idle";
    html(button, `${active ? ICON.stop : ICON.watch}<span>${esc(active ? t("Stop") : t("Play audio"))}</span>`);
    note(state === "loading" ? t("Preparing…") : state === "error" ? t("Preview unavailable.") : "");
  });
  function clear() {
    audio.stop();
    title.textContent = format.textContent = "";
    body.replaceChildren();
    note("");
  }
  function close() {
    clear();
    dialog.close();
  }
  function unavailable(reason: string) {
    dialog.dataset.kind = "file";
    const message = document.createElement("p");
    message.textContent = reason;
    body.replaceChildren(message);
  }
  function open(file: Attachment) {
    clear();
    title.textContent = file.name;
    format.textContent = (file.mime || extOf(file.name).toUpperCase() || "application/octet-stream") + " · " + formatSize(file.size);
    const preview = attachmentContent(file);
    dialog.dataset.kind = preview.kind;
    if (preview.kind === "image") {
      const img = document.createElement("img");
      img.alt = file.name;
      img.onerror = () => { if (body.contains(img)) unavailable(t("Preview unavailable.")); };
      img.src = preview.url;
      body.append(img);
    } else if (preview.kind === "text") {
      const pre = document.createElement("pre");
      pre.tabIndex = 0;
      pre.dir = "auto";
      pre.textContent = preview.text;
      body.append(pre);
      if (preview.truncated) note(t("Showing the beginning of this file."));
    } else if (preview.kind === "audio") {
      const button = el(`<button type="button" class="attachment-play" data-state="idle">${ICON.watch}<span>${esc(t("Play audio"))}</span></button>`);
      button.onclick = () => void audio.toggle(file.bytes);
      body.append(button);
    } else unavailable(preview.reason);
    if (!dialog.open) dialog.showModal();
  }
  dialog.querySelector("button")!.onclick = close;
  dialog.oncancel = (event) => { event.preventDefault(); close(); };
  dialog.onclose = () => { if (!dialog.open) clear(); };
  dialog.onclick = (event) => {
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) close();
  };
  return { open, close };
}
