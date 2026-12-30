// Stable IDs under test. Check against the rendered gallery before capturing a baseline.
export const matrix = {
  surfaces: ["deep-navy", "daylight", "type", "status"],
  conversation: ["welcome", "streaming", "markdown", "queue", "retry", "reconnect"],
  workbench: ["csv", "diff", "carousel", "files"],
  decisions: ["pending", "question", "approved", "declined", "helpers", "island"],
  studio: ["studio-map", "onboarding", "pairing", "preferences"],
  typography: ["long-ru", "long-zh", "long-path", "long-url", "mixed-script", "nested-notes"],
  resilience: [
    "reconnecting",
    "rate-limit",
    "empty-workspace",
    "helper-retry",
    "attachment-tray",
    "empty-search",
    "phone-320",
    "phone-390",
  ],
  layers: ["layered-review", "undo-stack", "keyboard"],
};
export const stateIds = Object.values(matrix).flat();
