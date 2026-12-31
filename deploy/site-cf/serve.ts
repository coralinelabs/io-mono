// The Worker of deploy/site-cf on this computer, over the built files, to look at the pages under the very policy
// they are served with: `deno run --allow-net=127.0.0.1 --allow-read=deploy deploy/site-cf/serve.ts [port] [host]`.
// It answers as the deployment's domain (deploy/deployment.ts; IO_DEPLOYMENT in the environment names another
// deployment's file, if the runtime may read it), or as the host named (the operator's own site, a name's address).
import { deployment } from "../deployment.ts";
import site from "./worker.ts";

let named: string | undefined;
try {
  named = Deno.env.get("IO_DEPLOYMENT");
} catch { /* not given leave to read it: the repository's own */ }
const service = await deployment(named), HOME = service.domain;
const dist = new URL("./dist", import.meta.url).pathname, port = Number(Deno.args[0] ?? 8790), host = Deno.args[1] ?? HOME;
const TYPES: Record<string, string> = { zip: "application/zip", html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", txt: "text/plain; charset=utf-8", woff2: "font/woff2", png: "image/png", svg: "image/svg+xml", ico: "image/x-icon", jpg: "image/jpeg", webp: "image/webp", webm: "video/webm", mp4: "video/mp4", json: "application/json" };
// (told what a deployed Worker is told: deploy/deployment.ts writes the same three into its configuration)
const env = {
  HOME,
  ORG: service.org,
  MOVED: JSON.stringify(service.moved),
  ASSETS: {
    async fetch(request: Request): Promise<Response> {
      const path = decodeURIComponent(new URL(request.url).pathname);
      if (path.split("/").includes("..")) return new Response("no", { status: 404 });
      try {
        const bytes = await Deno.readFile(`${dist}${path}`);
        return new Response(request.method === "HEAD" ? null : bytes, { headers: { "Content-Type": TYPES[path.slice(path.lastIndexOf(".") + 1)] ?? "application/octet-stream" } });
      } catch {
        return new Response("no such file", { status: 404 });
      }
    },
  },
};
Deno.serve({ hostname: "127.0.0.1", port, onListen: () => console.log(`site: http://127.0.0.1:${port}/`) }, async (request) => {
  const url = new URL(request.url);
  const as = new URL(`${url.pathname}${url.search}`, `https://${host}`);
  const answer = await site.fetch(new Request(as, request), env);
  const out = new Response(answer.body, answer);
  out.headers.delete("Strict-Transport-Security"); // (this is plain http on this computer)
  const where = out.headers.get("Location");
  if (where?.startsWith(`https://${HOME}/`)) out.headers.set("Location", where.slice(`https://${HOME}`.length));
  return out;
});
