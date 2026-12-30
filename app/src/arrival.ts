// A receipt belongs to a single open tab. A verified sync head says nothing about
// what someone has read, and a reset can reuse the same sequence numbers.
import type { Shown } from "./session.ts";
import { type Conversation, opens } from "./model.ts";

type Source = Pick<Shown, "boxId" | "me" | "entries">;

export function bookmark(c: Source, seq: number) {
  return {
    box: c.boxId, device: c.me.id, seq, hash: c.entries.chat[seq]?.hash,
    epoch: c.entries.box.findLast((e) => e.body.type === "history.reset")?.hash,
  };
}

export function arrived(c: Source, conversation: Conversation, mark: ReturnType<typeof bookmark>) {
  const now = bookmark(c, mark.seq);
  if (mark.box !== now.box || mark.device !== now.device || mark.epoch !== now.epoch ||
    mark.hash !== now.hash || (mark.seq >= 0 && !mark.hash)) return;

  let replies = 0, steps = 0, latest = -1, path: string | undefined;
  // Queued turns can receive work out of order. Never summarize streamed
  // fragments, requests, secrets or the person's own messages.
  for (const turn of conversation.turns) {
    for (const item of turn.items) {
      if (item.kind === "say" && item.line.by.kind === "agent" && !item.line.cut && item.line.seq > mark.seq) replies++;
    }
    for (const step of turn.steps) {
      if (step.seq <= mark.seq) continue;
      steps++;
      if (step.seq > latest && step.path && !step.path.endsWith("/") && opens(step.path)) {
        latest = step.seq;
        path = step.path;
      }
    }
  }
  if (steps || replies) return { replies, steps, path };
}
