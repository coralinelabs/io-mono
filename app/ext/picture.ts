// A picture of a tab's view, as the agent is given it (SPEC §16): in the view's own measure, so that a point of the
// picture is a point of the view whatever the screen's pixels are (the agent clicks at x,y of the view), and no larger
// than the box takes: 3 MiB as base64. One that is larger is made coarser, then smaller, and the step says by how much.

/** The most a picture may be, as base64. */
export const MOST = 3_000_000;
/** How a picture is tried, in order: its JPEG quality, and its size against the view's. */
export const TRIES: [quality: number, scale: number][] = [[60, 1], [40, 1], [40, 0.5], [30, 0.33]];
export const TOO_LARGE = "The view is too large to give as a picture: look at it as text.";

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * A capture of the view (a JPEG as base64, at the screen's own pixels) as a picture of a view `w` by `h`: given as it
 * is where it has the view's measure and fits; otherwise drawn anew at the view's measure, coarser and then smaller
 * until it fits. `scale`: the picture's size against the view's.
 */
export async function fitted(jpeg: string, w: number, h: number): Promise<{ jpeg: string; scale: number }> {
  const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(jpeg), (c) => c.charCodeAt(0))], { type: "image/jpeg" }));
  try {
    if (Math.abs(bitmap.width - w) <= 2 && Math.abs(bitmap.height - h) <= 2 && jpeg.length <= MOST) return { jpeg, scale: 1 };
    for (const [quality, scale] of TRIES) {
      const c = new OffscreenCanvas(Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)));
      c.getContext("2d")!.drawImage(bitmap, 0, 0, c.width, c.height);
      const out = base64(new Uint8Array(await (await c.convertToBlob({ type: "image/jpeg", quality: quality / 100 })).arrayBuffer()));
      if (out.length <= MOST) return { jpeg: out, scale };
    }
    throw new Error(TOO_LARGE);
  } finally {
    bitmap.close();
  }
}
