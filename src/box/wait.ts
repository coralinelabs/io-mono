// The two ways the daemon waits for something that may never come. Neither leaves a timer ticking behind it; whoever
// gives up on what it waited for closes it (a connection has no other end).

/** A pause that ends early when `signal` does. */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => (clearTimeout(timer), signal?.removeEventListener("abort", done), resolve());
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
    if (signal?.aborted) done();
  });
}

/** What `p` gives, or an error after `ms`. */
export function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no answer in time")), ms);
    p.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
