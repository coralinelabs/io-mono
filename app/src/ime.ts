/** Some keyboards end composition just before dispatching the keydown that accepts a candidate. */
export const composing = (event: Pick<KeyboardEvent, "isComposing" | "keyCode">): boolean =>
  event.isComposing || event.keyCode === 229;
