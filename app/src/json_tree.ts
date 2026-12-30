import { locale, t } from "./i18n.ts";
import { ICON } from "./icons.ts";
import { composing } from "./ime.ts";
import { el } from "./page.ts";
import { esc } from "./text.ts";

interface JsonNode {
  key?: string | number;
  path: string;
  raw: string;
  children?: JsonNode[];
}

// Make directional controls visible, including in copied paths and formatted JSON.
function visible(text: string): string {
  return text.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

/** Validate with the native parser, but read the source tokens in order. The
 * parsed JS object would drop duplicate keys, sort integer-like names and
 * round numbers. An ambiguous or very large input stays in the code viewer. */
export function jsonTree(text: string): JsonNode[] | undefined {
  if (text.length > 256 * 1024) return;
  try {
    JSON.parse(text);
    const tokens = text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]]|[^\s,:"{}\[\]]+/g);
    const next = (): string => tokens.next().value![0];
    const nodes: JsonNode[] = [];
    const decode = (token: string): string => {
      const value: string = JSON.parse(token);
      if (/[\ud800-\udfff]/u.test(value)) throw new Error("Unpaired surrogate");
      return value;
    };
    const read = (raw: string, path: string, depth: number, key?: string | number): JsonNode => {
      if (depth > 24 || nodes.length >= 512 || path.length > 2048) throw new RangeError();
      const node: JsonNode = { key, path, raw: visible(raw) };
      nodes.push(node);
      if (raw === "[" || raw === "{") {
        const array = raw === "[", end = array ? "]" : "}";
        const seen = new Set<string>();
        const children: JsonNode[] = node.children = [];
        for (let token = next(); token !== end; token = next()) {
          if (array) {
            const index = children.length;
            children.push(read(token, path + "[" + index + "]", depth + 1, index));
          } else {
            const name = decode(token);
            if (name.length > 512 || seen.has(name)) throw new RangeError();
            seen.add(name);
            const suffix = /^[a-zA-Z_]\w*$/.test(name) ? "." + name : "[" + visible(JSON.stringify(name)) + "]";
            children.push(read(next(), path + suffix, depth + 1, name));
          }
        }
      } else if (raw.startsWith('"')) decode(raw);
      return node;
    };
    read(next(), "$", 0);
    return nodes;
  } catch {
    return;
  }
}

/** Indent a subtree without converting any scalar to a JS number. */
export function formattedJSON(node: JsonNode, indent = ""): string {
  if (!node.children) return node.raw;
  const end = node.raw === "[" ? "]" : "}";
  if (!node.children.length) return node.raw + end;
  const pad = indent + "  ";
  const lines = node.children.map((child) => {
    const name = typeof child.key === "string" ? visible(JSON.stringify(child.key)) + ": " : "";
    return pad + name + formattedJSON(child, pad);
  });
  return node.raw + "\n" + lines.join(",\n") + "\n" + indent + end;
}

const branch = '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="5" cy="5" r="2"/><circle cx="15" cy="15" r="2"/><path d="M5 7v4a4 4 0 0 0 4 4h4"/></svg>';

function jsonRows(root: JsonNode): string {
  let index = 0;
  function row(node: JsonNode, depth: number): string {
    const { key, children, raw } = node;
    const name = key === undefined ? "$" : typeof key === "number" ? "[" + key + "]"
      : /^[a-zA-Z_]\w*$/.test(key) ? key : visible(JSON.stringify(key));
    const title = '<bdi>' + esc(name) + '</bdi>';
    const value = children ? (raw === "[" ? "[ ]" : "{ }") + " · " + children.length : raw;
    const kind = children ? "group" : raw.startsWith('"') ? "string" : "literal";
    const display = title + ' <bdi class="json-' + kind + '">' + esc(value) + '</bdi>';
    const label = children?.length
      ? '<button type="button" class="json-label" data-json="toggle" aria-expanded="' + (depth < 2) + '">' + ICON.back + display + '</button>'
      : '<span class="json-label" tabindex="0">' + display + '</span>';
    const action = (id: string, text: string, icon: string) => '<button type="button" data-json="' + id +
      '" title="' + esc(text) + '" aria-label="' + esc(text + " · " + node.path) + '">' + icon + '</button>';
    const content = '<div class="json-row" data-node="' + index++ + '">' + label +
      action("path", t("Copy JSON path"), branch) + action("value", t("Copy formatted value"), ICON.copy) + '</div>';
    const nested = children?.length ? '<ul' + (depth < 2 ? "" : " hidden") + '>' +
      children.map((child) => row(child, depth + 1)).join("") + '</ul>' : "";
    return "<li>" + content + nested + "</li>";
  }
  return "<ul>" + row(root, 0) + "</ul>";
}

export function inspectJSON(body: HTMLElement, text: string): boolean {
  const nodes = jsonTree(text);
  if (!nodes) return false;
  const tree = el('<section class="json-tree" aria-label="' + esc(t("JSON tree")) + '">' +
    '<div class="json-actions"><span class="json-count">' + esc(t("Nodes · {count}", { count: nodes.length.toLocaleString(locale) })) + '</span>' +
    (nodes.length > 1 ? '<button type="button" data-json="expand">' + esc(t("Expand all")) + '</button>' +
      '<button type="button" data-json="collapse">' + esc(t("Collapse all")) + '</button>' : "") +
    '</div><div class="json-note" role="status"><span></span></div>' + jsonRows(nodes[0]) + '</section>');
  const note = tree.querySelector<HTMLElement>(".json-note span")!;
  const toggles = tree.querySelectorAll<HTMLButtonElement>('[data-json="toggle"]');
  function toggle(button: HTMLElement, expanded: boolean) {
    button.setAttribute("aria-expanded", String(expanded));
    (button.parentElement!.nextElementSibling as HTMLElement).hidden = !expanded;
  }
  let timer: number | undefined;
  tree.onclick = async (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("button");
    if (!button) return;
    const action = button.dataset.json;
    if (action === "expand" || action === "collapse") {
      for (const item of toggles) toggle(item, action === "expand");
    } else if (action === "toggle") toggle(button, button.getAttribute("aria-expanded") !== "true");
    else if (action === "path" || action === "value") {
      const node = nodes[Number(button.parentElement!.dataset.node)];
      try {
        await navigator.clipboard.writeText(action === "path" ? node.path : formattedJSON(node));
        note.textContent = t("Copied");
      } catch {
        note.textContent = t("Couldn’t copy to the clipboard.");
      }
      clearTimeout(timer);
      timer = setTimeout(() => note.textContent = "", 2400);
    }
  };
  tree.onkeydown = (event) => {
    if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || composing(event)) return;
    const row = (event.target as Element).closest(".json-row");
    if (!row || !["Home", "End", "ArrowUp", "ArrowDown", "ArrowRight", "ArrowLeft"].includes(event.key)) return;
    event.preventDefault(); // Keep left/right in the tree, ahead of the artifact carousel.
    const current = row.querySelector<HTMLElement>(".json-label")!;
    const expanded = current.getAttribute("aria-expanded");
    if (event.key === "ArrowRight") {
      if (expanded === "false") toggle(current, true);
      else row.nextElementSibling?.querySelector<HTMLElement>(".json-label")?.focus();
    } else if (event.key === "ArrowLeft") {
      if (expanded === "true") toggle(current, false);
      else row.parentElement?.parentElement?.previousElementSibling?.querySelector<HTMLElement>(".json-label")?.focus();
    } else {
      const labels = [...tree.querySelectorAll<HTMLElement>(".json-label")].filter((label) => !label.closest("[hidden]"));
      const index = event.key === "Home" ? 0 : event.key === "End" ? labels.length - 1 :
        labels.indexOf(current) + (event.key === "ArrowUp" ? -1 : 1);
      labels[index]?.focus();
    }
  };
  body.replaceChildren(tree);
  return true;
}
