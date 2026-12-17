// For a test (test/vm_test.ts): a program on the computer that takes memory and holds it, and never leaves the
// computer less than `never` bytes to spare: when it would, it ends at once, and everything it held goes back. It
// takes `amount` bytes, 128 MiB at a time (each written, so that the computer gives it the pages), and says
// "holds <bytes>" once it holds them all; then it holds them, looking every 50 ms, until it is ended, or by itself
// after `most` ms.
const [amount, never, most] = Deno.args.map(Number);
const CHUNK = 128 << 20, held: Uint8Array[] = [];
setTimeout(() => Deno.exit(0), most);
const guard = () => {
  const spare = Deno.systemMemoryInfo().available;
  if (spare >= never) return;
  console.error(`the computer had ${Math.round(spare / 2 ** 20)} MiB to spare: everything this held is given back`);
  Deno.exit(3);
};
for (let took = 0; took < amount; took += CHUNK) {
  guard();
  held.push(new Uint8Array(Math.min(CHUNK, amount - took)).fill(1));
  await new Promise((r) => setTimeout(r, 10));
}
guard();
console.log(`holds ${held.reduce((n, b) => n + b.length, 0)}`);
for (;;) {
  guard();
  await new Promise((r) => setTimeout(r, 50));
}
