// Same calendar as the homepage, with stable IDs for saved wallpaper choices.
export const places = [
  { id: "mont-saint-michel", name: "Mont-Saint-Michel", region: "France" },
  { id: "great-wall", name: "Great Wall", region: "Jinshanling, China" },
  { id: "golden-gate", name: "Golden Gate", region: "California" },
  { id: "landwasser", name: "Landwasser Viaduct", region: "Switzerland" },
] as const;

export const wallpapers = places.flatMap(({ id }) =>
  ["day", "night"].flatMap((hour) => [`places/${id}-${hour}.webp`, `places/${id}-${hour}-phone.webp`])
);

const day = 86_400_000, launch = Date.UTC(2026, 11, 17);

export function dailyIndex(now: Date): number {
  const n = Math.floor((now.getTime() - launch) / day);
  return ((n % places.length) + places.length) % places.length;
}

export function untilTomorrow(now: Date): number {
  return (Math.floor(now.getTime() / day) + 1) * day - now.getTime();
}
