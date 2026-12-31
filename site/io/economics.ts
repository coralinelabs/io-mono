// Illustrative inputs, in the same order as the localized assumptions table.
// Usage is per working day. The appliance draws power throughout the month.
const tiers = [
  { price: 6000, watts: 250 },
  { price: 24000, watts: 1000 },
  { price: 72000, watts: 3000 },
];
export const months = 36;

export function estimate(seats: number, workflows: number, contextK: number) {
  const daily = seats * workflows;
  const input = daily * contextK * 1000;
  const tier = input <= 5_000_000 ? 0 : input <= 40_000_000 ? 1 : 2;
  const { price, watts } = tiers[tier];
  const cloud = 22 * (input * 3 + daily * 2000 * 12) / 1_000_000;
  const power = watts / 1000 * 720 * 0.16;
  const local = price / months + power;
  // Cash flow counts the purchase once, without a second amortization charge.
  const crossing = cloud > power ? price / (cloud - power) : Infinity;
  const breakEven = crossing <= months ? Math.ceil(crossing) : null;
  const spend = (month: number) => ({ api: cloud * month, own: price + power * month });
  return { tier, price, power, cloud, local, crossing, breakEven, spend };
}
