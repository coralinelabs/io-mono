// Shared by the bundled app and the public, unbundled homepage. Never return the matched material.
(() => {
  // Recovery codes are case insensitive. Also recognize a split group and common line wrapping.
  const recovery = /(?<![a-z0-9])(?:[a-z0-9]{4}(?:[\s-]+[a-z0-9]{4}){11,13}|[a-tv-z0-9]{51}[0og][a-tv-z0-9]{4})(?![a-z0-9])/gi;
  const regrouped = /(?<![a-z0-9])(?:[a-z0-9][ -]*){55}[a-z0-9](?![a-z0-9])/gi;
  globalThis.ioSensitive = (text, publicPage = true) => {
    if (/io-let5\./i.test(text)) return "enrollment";
    if (/(?:io-claude(?::\/\/|%3a%2f%2f)|#pair=|%23pair%3d)/i.test(text)) return "pairing";
    if (publicPage && /io-connect1\./i.test(text)) return "request";
    if (text.length < 48) return "";
    // A grouped key can abut an arbitrary letter or digit inside an image or archive.
    if (/(?:[a-tv-z0-9]{4}[\s-]+){12}[a-tv-z0-9]{3}[0og][\s-]+[a-tv-z0-9]{4}/i.test(text)) return "recovery";
    if (!/[0-9]/.test(text)) return "";
    for (const pattern of [recovery, regrouped]) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(text))) {
        const token = match[0];
        if (/[a-z]/i.test(token) && /[0-9]/.test(token) &&
            (pattern === recovery || (!/u/i.test(token) && /[0og]/i.test(token.replace(/[ -]/g, "")[51]) && (token.includes("-") || /[a-z0-9]{8}/i.test(token) || (token.match(/\d/g)?.length ?? 0) >= 6)))) return "recovery";
        // A short prefix before the actual code must not consume the start of a later match.
        pattern.lastIndex = match.index + 1;
      }
    }
    return "";
  };
})();
