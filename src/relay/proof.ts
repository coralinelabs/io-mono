// What a box signs for a relay, and what a relay passes on when one end of a dial closes. Shared by the box
// (src/box/relaylink.ts) and, through exchange.ts, by both relays, so that they agree.
import { utf8 } from "../core/bytes.ts";

/** What a box signs to prove its key to a relay: the relay's own name and its fresh challenge. */
export function relayText(host: string, challenge: string): Uint8Array {
  return utf8.encode(`${host}\n${challenge}`);
}

/** What a box signs to take one dial: the relay it is at, its own id and that dial's name, so the yes is good for nothing else. */
export function acceptText(host: string, boxId: string, session: string): Uint8Array {
  return utf8.encode(`${host}\n${boxId}\n${session}`);
}

/**
 * How one end closed, as the other end is told: a code of the application's own range (4000–4999) with its reason,
 * both as they are (they are the box's word to its device, or back); anything else is a plain close.
 */
export function passable(code: number, reason = ""): [number, string] {
  return code >= 4000 && code <= 4999 ? [code, reason] : [1000, ""];
}
