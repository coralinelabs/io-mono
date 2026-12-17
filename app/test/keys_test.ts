// The keys the agent may press in the person's browser (app/ext/keys.ts; SPEC §16): a list, and no chord on it is one
// a browser gives to the clipboard. Held here without a browser: every spelling of the clipboard's chords is refused;
// of everything the list takes, nothing reaches the browser with a key code and modifiers that its editing takes for
// copy, cut or paste (Blink's own table: Insert with Control or Shift, Delete with Shift, C, V and X with Control, and
// the same with Meta where that is the platform's); and a character's key code comes from a table, never from the
// character's own number (a full stop's number is Delete's key code, a hyphen's is Insert's). What a real browser does
// with the list is in test/ext (unruly.ts, `clipboard`).
import { assert, assertEquals } from "../../test/assert.ts";
import { chord, NAMED } from "../ext/keys.ts";

const MODS = ["Shift", "Control", "Alt", "Meta"];
/** That the list does not take a key (`says`: what its refusal says). */
function refused(k: string, says = ""): void {
  let e: Error | undefined;
  try {
    chord(k);
  } catch (x) {
    e = x as Error;
  }
  assert(e && e.message.includes(says), `${JSON.stringify(k)} is ${e ? `refused with: ${e.message}` : "taken"}`);
}
/** Every way to put some of the four modifiers before a key. */
function* spelled(key: string): Generator<string> {
  for (let m = 0; m < 16; m++) yield [...MODS.filter((_, i) => m & (1 << i)), key].join("+");
}
/** What the browser's editing takes for the clipboard, by key code and modifiers (on any platform). */
const clipboard = (c: { keyCode: number; shift: boolean; control: boolean; meta: boolean }) =>
  c.keyCode === 45 || (c.keyCode === 46 && c.shift) || ((c.control || c.meta) && [67, 86, 88].includes(c.keyCode));

Deno.test("keys: every chord of the clipboard is refused, however it is spelled", () => {
  for (const k of [
    "Control+c", "Control+C", "Control+v", "Control+V", "Control+x", "Control+X", "Ctrl+v", "Meta+c", "Meta+v", "Meta+x", "Cmd+v", "Control+Shift+v", "Shift+Control+V", "Meta+Shift+v",
    "Control+Alt+v", "Alt+Control+c", "Control+Meta+x", "Shift+Delete", "Control+Shift+Delete", "Shift+Meta+Delete", "Insert", "Control+Insert", "Shift+Insert", "Meta+Insert",
  ]) refused(k);
  for (const k of ["Control+v", "Meta+c", "Control+Shift+V", "Shift+Delete"]) refused(k, "clipboard");
});

Deno.test("keys: nothing the list takes is a chord of the clipboard to the browser, and a character's key code is its key's", () => {
  const ascii = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));
  let taken = 0;
  for (const key of [...Object.keys(NAMED), ...ascii, "é", "ß", "あ", " ", " "]) {
    for (const s of spelled(key)) {
      let c;
      try {
        c = chord(s);
      } catch {
        continue;
      }
      taken++;
      assert(!clipboard(c), `${s} goes to the browser as key code ${c.keyCode} with ${JSON.stringify(c)}`);
      // (a key code is a named key's, a letter's, a digit's, one of the US keyboard's signs, or none)
      assert(c.keyCode === 0 || Object.values(NAMED).some((n) => n.keyCode === c.keyCode) || (c.keyCode >= 65 && c.keyCode <= 90) || (c.keyCode >= 48 && c.keyCode <= 57) || (c.keyCode >= 186 && c.keyCode <= 192) || (c.keyCode >= 219 && c.keyCode <= 222), `${s}: key code ${c.keyCode}`);
    }
  }
  assert(taken > 500, `the list takes ${taken} chords of those tried`);
  for (const [k, code, shift] of [[".", 190, false], ["-", 189, false], ["'", 222, false], [",", 188, false], ["/", 191, false], ["?", 191, true], ["_", 189, true], ["!", 49, true], ["a", 65, false], ["A", 65, true], ["7", 55, false]] as const) {
    const c = chord(k);
    assert(c.keyCode === code && c.shift === shift && c.text === k && c.key === k, `${k}: ${JSON.stringify(c)}`);
  }
  // a character no key of the list stands for is typed as itself, with no key code, and takes no Control, Alt or Meta
  assertEquals(chord("é").keyCode, 0);
  assertEquals(chord("é").text, "é");
  refused("Control+é");
  refused("Alt+あ");
});

Deno.test("keys: what a page's own shortcuts and a field's editing take is on the list; what is no key is not", () => {
  for (const [k, want] of [
    ["Enter", { key: "Enter", keyCode: 13, text: "\r" }], ["Shift+Tab", { key: "Tab", keyCode: 9, shift: true }], ["Control+a", { key: "a", keyCode: 65, control: true, text: undefined }],
    ["Meta+a", { keyCode: 65, meta: true }], ["Control+z", { keyCode: 90 }], ["Control+Shift+z", { keyCode: 90, shift: true, control: true }], ["Control+y", { keyCode: 89 }],
    ["Control+Enter", { keyCode: 13, control: true, text: undefined }], ["Alt+ArrowLeft", { keyCode: 37, alt: true }], ["Control+k", { keyCode: 75 }], ["Control+/", { keyCode: 191 }],
    ["Shift+ArrowDown", { keyCode: 40, shift: true }], ["Control+Backspace", { keyCode: 8 }], ["Delete", { keyCode: 46, shift: false }], ["Control+Delete", { keyCode: 46, control: true }],
    ["Space", { key: " ", keyCode: 32, text: " " }], [" ", { key: " ", keyCode: 32 }], ["j", { key: "j", keyCode: 74, text: "j" }], ["Shift+a", { key: "A", keyCode: 65, shift: true, text: "A" }],
    ["+", { key: "+", keyCode: 187, shift: true }], ["Control++", { keyCode: 187, control: true }], ["Ctrl+a", { control: true }], ["Cmd+a", { meta: true }], ["Alt+c", { keyCode: 67, alt: true, control: false, meta: false }],
  ] as const) {
    const c = chord(k) as unknown as Record<string, unknown>;
    for (const [f, v] of Object.entries(want)) assertEquals(c[f], v, `${k}: ${f}`);
  }
  for (const k of ["", "ab", "F5", "F12", "Control", "Control+", "Control+Control+a", "Shift+Shift+a", "Banana+a", "enter", "Control+Shift", "PrintScreen", "Paste", "Copy", "Cut", "BrowserBack+a", "a+b", "Control+ab"]) {
    refused(k, "not a key");
  }
});
