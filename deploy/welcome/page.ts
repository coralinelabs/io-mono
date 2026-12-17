// The service knows the public example. The browser only supplies the
// current edition, lighting and six sampled colors, never DOM text or pixels.
const scenes = {
  "mont-saint-michel": "Mont-Saint-Michel, France. An abbey above a tidal bay. Calm, a little curious.",
  "great-wall": "Jinshanling, China. The Great Wall winds between watchtowers on mountain ridges. Quietly adventurous.",
  crossing: "Golden Gate Bridge, San Francisco. Red towers, the bay and the Marin hills. Breezy and practical.",
  landwasser:
    "Landwasser Viaduct near Filisur, Switzerland. A train crosses stone arches above the river. Gently playful.",
};
type Light = "day" | "night";
export interface Page {
  scene: keyof typeof scenes;
  light: Light;
  tone: Light;
  colors?: string[];
}

export function isPage(value: unknown): value is Page {
  if (!value || typeof value !== "object") return false;
  const { scene, light, tone, colors } = value as Page;
  return typeof scene === "string" && Object.hasOwn(scenes, scene) &&
    (light === "day" || light === "night") && (tone === "day" || tone === "night") &&
    (colors === undefined || (Array.isArray(colors) && colors.length === 6 &&
      colors.every((c) => typeof c === "string" && /^#[A-F0-9]{6}$/.test(c)))) &&
    Object.keys(value).every((k) => ["scene", "light", "tone", "colors"].includes(k));
}

export function describePage(page?: Page) {
  const scene = page ? `${page.light} scene: ${scenes[page.scene]}` : "Scene unknown.";
  const colors = page?.colors
    ? `Exact ${page.tone} palette in order: ${page.colors.join(", ")}. Give all six verbatim when asked.`
    : "Swatches unavailable. Don't invent codes. They appear below the preview once loaded.";
  return `${scene} Let the mood color your tone subtly. Only mention the scenery if relevant.
Homepage layout, top to bottom:
Open Source and Cyber. Claim an address or Download Io, either order.
In the example above chat a visitor asks for a color picker while keeping their image private. Cora sends Claude Code a separate brief (quoted below) and six hex codes, keeps the render, tests Palette.html. It's an illustration, no actual task or user image. ${colors}
Palette.html, the sidebar and agent dots here are examples and do nothing when clicked. Two green dots represent Cora and one helper. The chat is live.
Below: the original render, brief and swatches, then How Cora works. Here Take control enables ONLY the color picker. Permissions are simulated. Don’t apply in-app instructions to these demos. Guide facts follow.
`;
}
