// Io's own codes, which the page script never gives the agent from a page, as text or in a picture (SPEC §16): a link
// of Io's as it is pasted (io-claude://…), as an address carries it (#pair=…) and percent-encoded; a new device's
// enrollment note (io-let5.…, which carries that device's first key, SPEC §10); a new browser's sealed request
// (io-connect1.…), with the lines of 512 characters its command is wrapped in and the last one, short, before the
// command's end (IO_REQUEST); and a recovery code (SPEC §9), 56 characters in fourteen groups of four, in either
// case, with spaces or hyphens between or run together, as Io takes it. A code cut short by a group or two is still the code (the seed is all there, or is found by trying 2^16 values
// against the name's public key), so twelve groups or more are hidden, or 48 to 56 characters run together; and only
// where both a digit and a letter are among them, so that a row of years or of short words is read as it is.
const C = "[0-9A-Z]", S = "[\\s-]";
const RECOVERY = `(?<!${C})(?=(?:${S}*${C}){0,55}?${S}*\\d)(?=(?:${S}*${C}){0,55}?${S}*[A-Z])(?:${C}{4}(?:${S}+${C}{4}){11,}|${C}{48,56})(?!${C})`;
const REQUEST = `io-connect1\\.[^\\s"'<>]*(?:\\s+[A-Za-z0-9_-]{512}(?![A-Za-z0-9_-]))*(?:\\s+[A-Za-z0-9_-]{1,512}(?=\\s+IO_REQUEST))?`;

/** Every code of Io's in a text (global: whoever runs it sets `lastIndex` first, as `replace` does). */
export const IO_CODE = new RegExp(`io-claude(?::\\/\\/|%3A%2F%2F)[^\\s"'<>]*|(?:#pair=|%23pair%3D)[^\\s"'<>]*|io-let5\\.[^\\s"'<>]*|${REQUEST}|${RECOVERY}`, "gi");
