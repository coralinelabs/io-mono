// The few assertions the tests need, so the test suite has no dependency either.

export function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

export function assertEquals<T>(actual: T, expected: T, msg?: string): void {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg ?? "not equal"}\n  actual:   ${a}\n  expected: ${e}`);
}

export async function assertRejects(fn: () => Promise<unknown>, includes?: string): Promise<Error> {
  try {
    await fn();
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    if (includes && !err.message.includes(includes)) {
      throw new Error(`rejected with "${err.message}", expected it to include "${includes}"`);
    }
    return err;
  }
  throw new Error("expected a rejection");
}
