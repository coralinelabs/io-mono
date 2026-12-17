// One message per line, as Io reads another program inside the workspace (the ACP bridge, the `host` tool's server, the
// runner of an agent beside the person's own). It imports nothing, so that the workspace is given it as a file of its own.

/**
 * A program's lines, one whole line at a time, read as UTF-8. A line longer than `max` characters is let go by, all
 * of it, and never held: what comes after its end is a line of its own again (the rest of a long line is not taken
 * for a message). What is left after the last line break is nothing, unless `last`: then it is a line too (a
 * program's last words, which a message of a connection that was cut never is). `signal`: no more is read, and the
 * stream is let go of.
 */
export async function* lines(from: ReadableStream<Uint8Array>, max: number, o: { last?: boolean; signal?: AbortSignal } = {}): AsyncGenerator<string> {
  let buf = "", passing = false; // passing: in the middle of a line that was too long
  for await (const chunk of from.pipeThrough(new TextDecoderStream(), { signal: o.signal })) {
    buf += chunk;
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      if (!passing && nl <= max) yield buf.slice(0, nl);
      passing = false;
      buf = buf.slice(nl + 1);
    }
    if (buf.length > max) (buf = "", passing = true);
  }
  if (o.last && !passing && buf) yield buf;
}
