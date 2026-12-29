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

/** Scan all raw bytes, including binary and UTF-16 formats, before a single byte leaves this browser. */
export async function scanFile(file: Blob): Promise<string> {
  const chunk = 256 * 1024;
  let tail = "", tail16le = "", tail16be = "";
  const latin1 = new TextDecoder("latin1");
  const utf16le = new TextDecoder("utf-16le");
  const utf16be = new TextDecoder("utf-16be");
  const check = (part: string, prev: string): [string, string] => {
    const sample = (prev + part).replace(/[\s-]{2,}/g, "-");
    return [sensitive(sample), sample.slice(-256)];
  };
  for (let offset = 0; offset < file.size; offset += chunk) {
    // The codes use ASCII. Keep a bounded overlap, including across long runs of separators.
    const bytes = new Uint8Array(await file.slice(offset, offset + chunk).arrayBuffer());
    let why: string;
    [why, tail] = check(latin1.decode(bytes), tail);
    if (why) return why;
    if (bytes.includes(0)) {
      [why, tail16le] = check(utf16le.decode(bytes), tail16le);
      if (why) return why;
      [why, tail16be] = check(utf16be.decode(bytes), tail16be);
      if (why) return why;
    } else {
      tail16le = "";
      tail16be = "";
    }
  }
  return "";
}
