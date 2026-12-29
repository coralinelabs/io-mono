// The only consumer of this interface is the authenticated local console. It is deliberately
// separate from the daemon's DoorLink and from all device and guest protocol messages.
import { utf8 } from "./bytes.ts";
import { deviceLabel } from "./channel.ts";
import type { Roster } from "./log.ts";
import { encodeTuple } from "./suite.ts";

export const BROWSER_REQUEST_MS = 10 * 60_000;

export interface OwnerConsole {
  ownerEnrollment(note: string, after: string, signature: string): Promise<void>;
}

/** The ordinary signed device.add is public. This separate approval binds the entire private
 * enrollment note and the exact roster at review, and only goes over the local Door socket. */
export function ownerIntent(after: string, note: string): Uint8Array {
  return encodeTuple("owner enrollment", utf8.encode(after), utf8.encode(note));
}

/** Resolve a duplicate name the same way in the review, the signed entry and the Door. */
export function enrollmentLabel(roster: Roster, name: string): string {
  const taken = new Set([...roster.devices.values()].map((d) => d.name)), base = deviceLabel(name);
  let label = base;
  for (let n = 2; taken.has(label); n++) label = `${deviceLabel(base, 76)} ${n}`;
  return label;
}
