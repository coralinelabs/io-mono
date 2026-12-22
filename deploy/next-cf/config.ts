// Only an exact hostname and a dedicated Worker. No production routes or secrets.
import { parse, zoneOf } from "../deployment.ts";

export function nextConfig(text: string) {
  const { domain, cloudflare } = parse(text);
  if (!cloudflare) throw new Error("The deployment must define Cloudflare Workers.");
  const route = `next.${domain}/*`;
  const zone = zoneOf(route, cloudflare.zones);
  if (!zone) throw new Error("The preview hostname needs a matching zone.");
  return {
    name: cloudflare.site.worker + "-next",
    main: "worker.ts",
    compatibility_date: "2026-09-01",
    workers_dev: false,
    preview_urls: false,
    routes: [{ pattern: route, zone_name: zone }],
    vars: { DOMAIN: domain },
    assets: { directory: "./dist", binding: "ASSETS", run_worker_first: true, html_handling: "none" },
    services: [
      { binding: "PUBLIC_SITE", service: cloudflare.site.worker },
      { binding: "NAMES", service: cloudflare.relay.worker },
    ],
  };
}

if (import.meta.main) {
  const file = Deno.args[0] ?? new URL("../deployment.json", import.meta.url);
  const config = nextConfig(await Deno.readTextFile(file));
  for (const [key, name] of [["HOST_INSTALLER", "install.sh"], ["HOST_PACKAGE", "io.tgz"]]) {
    const body = await Deno.readFile(new URL(`.host/${name}`, import.meta.url));
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
    Object.assign(config.vars, { [key]: Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("") });
  }
  console.log(JSON.stringify(config, null, 2));
}
