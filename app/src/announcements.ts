import type { Entry } from "../../src/core/log.ts";
import type { Now } from "./chat.ts";
import { t } from "./i18n.ts";
import { stateOf, windows } from "./model.ts";

/** Announce the event, never the contents of a reply, script, question or secret. */
export function announcement(entry: Pick<Entry, "hash" | "by" | "body">, at?: Now) {
  if (!at?.live) return;
  const { body, by, hash } = entry;
  if (body.type === "say" && by.kind === "agent" && by.name === "lead") {
    return { region: "reply-status", message: t("Reply ready.") };
  }
  const { logs, now, confirmed } = at;
  if (body.type === "question" || body.type === "secret" || body.type === "model.ask") {
    const ask = logs.chat.asks.get(hash);
    if (!ask || ask.end) return;
  } else if (body.type === "request" || body.type === "declined") {
    const request = logs.chat.requests.get(body.type === "request" ? hash : body.request);
    if (!request || stateOf(request, logs, now, windows(logs, now, confirmed)).kind !== "ask") return;
  } else return;
  return { region: "decision-status", message: t("A decision needs your attention.") };
}
