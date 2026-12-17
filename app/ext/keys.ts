// The keys the agent may press in the person's browser (SPEC §16): a list, held on the device for both browsers
// before a driver is asked. A named key, or one character; alone or with Shift; with Control, Alt or Meta, a named key
// or a letter, a digit or a sign of the keyboard. No chord on the list is one a browser gives to the clipboard, on any
// platform: Control or Meta with c, x or v (copy, cut, paste; with Shift, paste as plain text), Insert with Control
// or Shift, and Shift+Delete (the cut of Windows and Linux). The agent never reads what the person copied, and never
// puts something of its own in its place.
// Each key goes to the browser with its own virtual key code, from the tables here: the browser's editing goes by that
// code, and a character's own number is another key's code (a full stop's is Delete's, a hyphen's Insert's, an
// apostrophe's the right arrow's).

/** A key as the browser is given it. */
export interface Chord {
  /** The key's value, as a page's events name it ("Enter", "a", "A", "?"). */
  key: string;
  /** The physical key, as a page's events name it ("KeyA", "Slash"); "" where no key of the list stands for it. */
  code: string;
  /** The virtual key code; 0 for a character that is only typed. */
  keyCode: number;
  /** What it types, when it is pressed without Control, Alt or Meta. */
  text?: string;
  shift: boolean;
  control: boolean;
  alt: boolean;
  meta: boolean;
}

/** The keys with a name. */
export const NAMED: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
};
/** The signs of a US keyboard: each key's code, and what it gives alone and with Shift. */
const SIGNS: [code: string, keyCode: number, plain: string, shifted: string][] = [
  ["Semicolon", 186, ";", ":"], ["Equal", 187, "=", "+"], ["Comma", 188, ",", "<"], ["Minus", 189, "-", "_"], ["Period", 190, ".", ">"], ["Slash", 191, "/", "?"],
  ["Backquote", 192, "`", "~"], ["BracketLeft", 219, "[", "{"], ["Backslash", 220, "\\", "|"], ["BracketRight", 221, "]", "}"], ["Quote", 222, "'", '"'],
];
const DIGITS = ")!@#$%^&*("; // what Shift gives on 0 to 9
const MODS: Record<string, "shift" | "control" | "alt" | "meta"> = { Shift: "shift", Control: "control", Ctrl: "control", Alt: "alt", Meta: "meta", Cmd: "meta" };

const NOT_A_KEY = "is not a key Io presses: Enter, Escape, Tab, Backspace, Delete, the arrows (ArrowUp…), PageUp, PageDown, Home, End, Space, BrowserBack, or one character, " +
  "with Shift, Control, Alt or Meta before it (Control+a)";
const CLIPBOARD = "Io presses no key of the clipboard for you (copy, cut or paste): what the person copied is theirs to keep, and you are never given it. Type the text you mean instead.";

/** One character of the keyboard: its key, and whether Shift gives it. */
function sign(c: string): { code: string; keyCode: number; shift: boolean } | undefined {
  if (/^[a-z]$/.test(c)) return { code: `Key${c.toUpperCase()}`, keyCode: c.toUpperCase().charCodeAt(0), shift: false };
  if (/^[A-Z]$/.test(c)) return { code: `Key${c}`, keyCode: c.charCodeAt(0), shift: true };
  if (/^[0-9]$/.test(c)) return { code: `Digit${c}`, keyCode: 48 + Number(c), shift: false };
  if (c === " ") return { code: "Space", keyCode: 32, shift: false };
  const d = DIGITS.indexOf(c);
  if (d >= 0) return { code: `Digit${d}`, keyCode: 48 + d, shift: true };
  for (const [code, keyCode, plain, shifted] of SIGNS) if (c === plain || c === shifted) return { code, keyCode, shift: c === shifted };
  return undefined;
}

/**
 * A key as it is spelled to the tool ("Enter", "Control+a", "?"), as the browser is given it. Throws, in words for
 * the agent, for what is not on the list.
 */
export function chord(spelled: string): Chord {
  // (the last part is the key; a plus sign is a key too: "+", "Control++")
  const plus = spelled === "+" || spelled.endsWith("++");
  const parts = (plus ? spelled.slice(0, -1) : spelled).split("+"), last = plus ? "+" : parts.pop() ?? "";
  if (plus) parts.pop();
  const c: Chord = { key: "", code: "", keyCode: 0, shift: false, control: false, alt: false, meta: false };
  for (const p of parts) {
    const m = MODS[p];
    if (!m || c[m]) throw new Error(`${JSON.stringify(spelled.slice(0, 40))} ${NOT_A_KEY}.`);
    c[m] = true;
  }
  const strong = c.control || c.alt || c.meta, named = Object.hasOwn(NAMED, last) ? NAMED[last] : undefined;
  if (named) {
    // (Shift+Delete is the cut of Windows and Linux)
    if (last === "Delete" && c.shift) throw new Error(CLIPBOARD);
    return { ...c, key: named.key, code: named.code, keyCode: named.keyCode, ...(named.text !== undefined && !strong ? { text: named.text } : {}) };
  }
  if ([...last].length !== 1) throw new Error(`${JSON.stringify(spelled.slice(0, 40))} ${NOT_A_KEY}.`);
  const s = sign(last);
  // (a character no key of the list stands for is typed as itself, and is no chord)
  if (!s) {
    if (strong || c.shift) throw new Error(`${JSON.stringify(spelled.slice(0, 40))} ${NOT_A_KEY}.`);
    return { ...c, key: last, text: last };
  }
  if ((c.control || c.meta) && [67, 86, 88].includes(s.keyCode)) throw new Error(CLIPBOARD);
  // (a letter with Shift is its capital, as a keyboard gives it)
  const shift = c.shift || s.shift, key = c.shift && /^[a-z]$/.test(last) ? last.toUpperCase() : last;
  return { ...c, shift, key, code: s.code, keyCode: s.keyCode, ...(strong ? {} : { text: key }) };
}
