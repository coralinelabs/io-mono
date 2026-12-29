// One message per line, as Io reads another program inside the workspace (the ACP bridge, the `host` tool's server, the
// runner of an agent beside the person's own). It imports nothing, so that the workspace is given it as a file of its own.

/**
 * A program's lines, one whole line at a time, read as UTF-8. A line longer than `max` UTF-8 bytes is let go by, all
 * of it, and never held: what comes after its end is a line of its own again (the rest of a long line is not taken
 * for a message). What is left after the last line break is nothing, unless `last`: then it is a line too (a
 * program's last words, which a message of a connection that was cut never is). `signal`: no more is read, and the
 * stream is let go of.
 */
export async function* lines(from: ReadableStream<Uint8Array>, max: number, o: { last?: boolean; signal?: AbortSignal } = {}): AsyncGenerator<string> {
  const reader = from.getReader(), dec = new TextDecoder("utf-8", { ignoreBOM: true });
  const onAbort = () => void reader.cancel(o.signal?.reason).catch(() => {});
  if (o.signal?.aborted) {
    await reader.cancel(o.signal.reason).catch(() => {});
    reader.releaseLock();
    return;
  }
  o.signal?.addEventListener("abort", onAbort, { once: true });
  const join = (parts: Uint8Array[], total: number): Uint8Array => {
    if (parts.length === 1) return parts[0];
    const out = new Uint8Array(total);
    let at = 0;
    for (const p of parts) (out.set(p, at), at += p.length);
    return out;
  };
  let parts: Uint8Array[] = [], size = 0, passing = false, eof = false, first = true; // passing: in the middle of a line that was too long
  const decode = (buf: Uint8Array): string => {
    const text = dec.decode(buf);
    if (!first) return text;
    first = false;
    return text.startsWith("\uFEFF") ? text.slice(1) : text;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        eof = true;
        break;
      }
      if (o.signal?.aborted) break;
      let start = 0;
      for (;;) {
        const nl = value.indexOf(10, start);
        if (nl < 0) {
          const tail = value.subarray(start);
          if (!passing) {
            if (size + tail.length > max) (parts = [], size = 0, passing = true);
            else if (tail.length) (parts.push(tail.slice()), size += tail.length);
          }
          break;
        }
        const seg = value.subarray(start, nl);
        if (!passing && size + seg.length <= max) {
          if (seg.length) (parts.push(seg), size += seg.length);
          yield size ? decode(join(parts, size)) : (first = false, "");
        }
        parts = [], size = 0, passing = false, first = false;
        start = nl + 1;
      }
    }
    if (o.last && !passing && size > 0 && !o.signal?.aborted) yield decode(join(parts, size));
  } finally {
    o.signal?.removeEventListener("abort", onAbort);
    if (!eof) await reader.cancel(o.signal?.reason).catch(() => {});
    reader.releaseLock();
  }
}
