# io-inside look: what the workspace's desktop shows, as text, for an agent whose model does not see (SPEC §13). Run by
# the desktop's service (screen.ts) as desk, in the desktop's own session, it reads the accessibility tree the apps
# give (AT-SPI: Firefox, and the apps built with GTK or Qt) and prints one line of JSON:
#   {windows: [{app, title, active}], items: [{role, name, x, y}], text}
# `items` are the things of the active window that can be acted on, where they are on the screen (their middle);
# `text` is what it says, in the order it is read. A field is named by its label, never by what is in it, and nothing
# of a password field's is read. Bounded: so many nodes, so many items, so much text.
import json
import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi  # noqa: E402

NODES, ITEMS, TEXT, W, H = 6000, 300, 12000, 1280, 800
ACT = {
    "link", "push button", "toggle button", "check box", "radio button", "combo box", "entry", "password text",
    "menu item", "check menu item", "radio menu item", "page tab", "spin button", "slider", "tree item", "menu",
    "list item", "icon",
}
SAYS = {
    "paragraph", "heading", "label", "static", "caption", "list item", "table cell", "cell", "section", "document web",
    "document frame", "block quote", "description term", "description value", "footer", "header", "text", "terminal",
    "form", "article", "landmark", "status bar", "notification", "alert", "tooltip",
}
S = Atspi.StateType
seen = [0]
items, lines, size = [], [], [0]


def where(o):
    try:
        e = o.get_extents(Atspi.CoordType.SCREEN)
    except Exception:
        return None
    x, y = e.x + e.width // 2, e.y + e.height // 2
    return (x, y) if e.width > 0 and e.height > 0 and 0 <= x < W and 0 <= y < H else None


def text_of(o, role):
    """What the node says in its own words: its text, each embedded child (a link) put in by its name."""
    if role in ("password text", "entry", "spin button", "combo box"):
        return ""
    try:
        t = o.get_text_iface()
        if t is None:
            return ""
        n = min(Atspi.Text.get_character_count(t), 4000)
        s = Atspi.Text.get_text(t, 0, n)
    except Exception:
        return ""
    if "￼" in s:
        parts, k = s.split("￼"), 0
        out = parts[0]
        for p in parts[1:]:
            c = o.get_child_at_index(k) if k < o.get_child_count() else None
            k += 1
            out += ((c.get_name() or "") if c is not None else "") + p
        s = out
    return " ".join(s.split())


def walk(o, depth):
    if seen[0] >= NODES or o is None:
        return
    seen[0] += 1
    try:
        st, role, name = o.get_state_set(), o.get_role_name(), (o.get_name() or "")
    except Exception:
        return
    if depth > 1 and not st.contains(S.SHOWING):
        return
    if role in ACT and len(items) < ITEMS:
        at = where(o)
        if at is not None:
            label = name if role not in ("entry", "password text") else (name or ("password" if role == "password text" else "field"))
            items.append({"role": role, "name": " ".join(label.split())[:120], "x": at[0], "y": at[1]})
    if role in SAYS and size[0] < TEXT:
        said = text_of(o, role)
        if said and where(o) is not None:
            lines.append(said)
            size[0] += len(said)
    for i in range(min(o.get_child_count(), 2000)):
        try:
            walk(o.get_child_at_index(i), depth + 1)
        except Exception:
            pass


windows, active = [], None
desktop = Atspi.get_desktop(0)
for i in range(desktop.get_child_count()):
    app = desktop.get_child_at_index(i)
    if app is None:
        continue
    for j in range(min(app.get_child_count(), 50)):
        w = app.get_child_at_index(j)
        if w is None:
            continue
        on = w.get_state_set().contains(S.ACTIVE)
        windows.append({"app": (app.get_name() or "")[:60], "title": " ".join((w.get_name() or "").split())[:200], "active": on})
        if on:
            active = w
if active is not None:
    walk(active, 0)
# (a line that says no more than the one before it, as a link's text inside its list item, is said once)
said = [l for k, l in enumerate(lines) if k == 0 or l not in lines[k - 1]]
print(json.dumps({"windows": windows, "items": items, "text": "\n".join(said)[:TEXT]}))
