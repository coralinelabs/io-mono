import { assert, assertEquals } from "../../test/assert.ts";
import { shortcutGroups, shortcutsKey } from "../src/shortcuts.ts";

Deno.test("the shortcut sheet accepts a question mark without taking over typing or composition", () => {
  const key = (options: Partial<KeyboardEvent> = {}) => shortcutsKey({ key: "?", ...options } as KeyboardEvent);
  assert(key());
  assert(key({ shiftKey: true }));
  for (const options of [
    { key: "/" }, { key: "F1" }, { isComposing: true }, { keyCode: 229 }, { repeat: true }, { defaultPrevented: true },
    { metaKey: true }, { altKey: true }, { ctrlKey: true },
  ]) assert(!key(options));
  for (const tag of ["input", "textarea", "select", "[contenteditable]", '[role="textbox"]', '[role="searchbox"]']) {
    const target = { closest: (query: string) => query.split(",").includes(tag) } as unknown as HTMLElement;
    assert(!key({ target }));
  }
  assert(!key({ target: { isContentEditable: true } as HTMLElement }));
  assert(key({ target: { closest: () => null } as unknown as HTMLElement }));
});

Deno.test("shortcut groups distinguish the palette, library and transcript on both platforms", () => {
  for (const mac of [true, false]) {
    const groups = shortcutGroups(mac);
    const keys = new Map(groups.flatMap(([, rows]) => rows));
    const mod = mac ? "⌘" : "Ctrl";
    assertEquals(groups.length, 6);
    assertEquals(keys.get("Command palette"), mod + " K");
    assertEquals(keys.get("Session library"), mod + " Shift F");
    assertEquals(keys.get("Find in conversation"), mod + " Shift K");
    assertEquals(keys.get("Reset width"), "Enter");
    assertEquals(keys.get("Fit the graph"), "F");
    assertEquals(keys.get("Focus another option"), "← ↑ ↓ →");
    assertEquals(keys.get("Activate the focused choice"), "Enter / Space");
  }
});
