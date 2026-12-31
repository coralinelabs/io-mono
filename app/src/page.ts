// What the views share: the page's elements, the few things on screen that are not in the log, and three helpers.
import type { AgentInfo } from "../../src/core/wire.ts";

export const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

/** Area left to read a request between the header and the composer, including the jump button. */
export function readingArea(): { top: number; bottom: number } {
  const top = Math.max(68, $("bar").getBoundingClientRect().bottom, $("finder").getBoundingClientRect().bottom);
  return { top: top + 12, bottom: $("dock").getBoundingClientRect().top - 48 };
}

// Markup reaches the page in one place. The page's policy asks for it (Trusted Types, where the browser has them):
// a string assigned as markup anywhere else is refused by the browser, so the next place that builds some cannot
// forget this one. What goes in is the app's own markup, with `esc` (text.ts) around everything that is not.
const policy = (globalThis as { trustedTypes?: { createPolicy(name: string, rules: { createHTML(s: string): string }): { createHTML(s: string): string } } })
  .trustedTypes?.createPolicy("io", { createHTML: (s) => s });

/** Makes `markup` the content of `node`. */
export function html(node: Element | HTMLTemplateElement, markup: string): void {
  node.innerHTML = policy ? policy.createHTML(markup) : markup;
}

/** One element from markup. */
export function el(markup: string): HTMLElement {
  const t = document.createElement("template");
  html(t, markup.trim());
  return t.content.firstElementChild as HTMLElement;
}

export const S = {
  name: "Cora", // the lead's name on screen
  me: "", // this device's id
  agents: [] as AgentInfo[],
  live: new Map<string, string>(), // what an agent is saying right now, before it is said
  devices: new Map<string, { name: string; at?: number }>(), // every device the list ever named, by id: its name, and when it was let in
};

const motion = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : undefined;
export let reduced = motion?.matches ?? false;
motion?.addEventListener("change", (e) => reduced = e.matches);

/** A worker's or guest's name as a person reads it: "lead/tests" is "tests"; the lead is the name you gave it. */
export function shown(agent: string): string {
  if (agent === "lead") return S.name;
  return agent.split("/").pop() || agent;
}
