import "./sensitive.js";
import { t } from "./i18n.ts";

declare global {
  var ioSensitive: (text: string, publicPage?: boolean) => "" | "recovery" | "pairing" | "request" | "enrollment";
}

/** Only a sealed handoff deliberately sent in the trusted conversation may pass. */
export function sensitive(text: string, allowRequest = false): string {
  switch (globalThis.ioSensitive(text, !allowRequest)) {
    case "enrollment": return t("Paste the enrollment note into the recovery terminal that gave you the link.");
    case "pairing": return t("Use this pairing link only in Io setup.");
    case "recovery": return t("Recovery key blocked. Enter it only when the Io installer asks for it. It restores your address only.");
    case "request": return t("Use this browser request only in your trusted workspace.");
    default: return "";
  }
}

/** Scan all raw bytes, including binary formats, before a single byte leaves this browser. */
export async function scanFile(file: Blob): Promise<string> {
  const chunk = 256 * 1024;
  let tail = "";
  const decoder = new TextDecoder("latin1");
  for (let offset = 0; offset < file.size; offset += chunk) {
    // The codes use ASCII. Keep a bounded overlap, including across long runs of separators.
    const part = decoder.decode(await file.slice(offset, offset + chunk).arrayBuffer());
    const sample = (tail + part).replace(/[\s-]{2,}/g, "-");
    const why = sensitive(sample);
    if (why) return why;
    tail = sample.slice(-256);
  }
  return "";
}
