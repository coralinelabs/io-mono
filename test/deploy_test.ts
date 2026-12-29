// The deploy of Io's two Workers (deploy/deploy.sh, deploy/agree.sh), with stand-ins for wrangler and for the relay
// as the world fetches from it: the package and its installer are built once, the relay is deployed with them and
// then the pages with the extension's packages, which vouch for that very installer (and no app: Io in a browser is
// its extension), which the relay keeps by its hash; and the pages deployed alone, against a relay that serves
// another installer, say so and fail. And retiring a hash (deploy/retire.sh), which the relay's deploy applies. The
// builds are this tree's own (they write its ignored build folders).
import { assert, assertEquals } from "./assert.ts";
import { recipeFiles } from "../src/door/recipe.ts";
import { VERSION } from "../app/ext/manifest.ts";
import { unzip } from "../app/ext/zip.ts";
import { deployment, retire } from "../deploy/deployment.ts";

const repo = Deno.realPathSync(new URL("..", import.meta.url).pathname);
const opts = { sanitizeResources: false, sanitizeOps: false };

/**
 * wrangler, as a stand-in: notes which Worker was deployed; what the relay serves from then on as the latest is its
 * installer, which it keeps by its hash beside the ones before, and the list of retired hashes it was built with is kept.
 */
const WRANGLER = `#!/bin/sh
echo "deploy $(basename "$PWD")" >> "$FAKE/wrangler.log"
if [ "$(basename "$PWD")" = relay-cf ]; then
  cp install.sh "$FAKE/served"
  mkdir -p "$FAKE/kept" && cp install.sh "$FAKE/kept/$(sha256sum install.sh | cut -d' ' -f1).sh"
  cp retired.json "$FAKE/retired.json"
fi
`;
/** curl, as the world fetches the relay's installer: by its hash what it keeps (or a refusal), else what was deployed there last. */
const CURL = `#!/bin/sh
for a; do url=$a; done
echo "$url" >> "$FAKE/curl.log"
case $url in
*/install/*.sh\\?*) f=\${url##*/install/} && f=\${f%%\\?*} && [ -f "$FAKE/kept/$f" ] && cat "$FAKE/kept/$f" || exit 22 ;;
*) [ -f "$FAKE/served" ] && cat "$FAKE/served" ;;
esac
`;

async function world() {
  const fake = await Deno.makeTempDir({ prefix: "io-deploy-" });
  await Deno.mkdir(`${fake}/bin`);
  await Deno.writeTextFile(`${fake}/wrangler`, WRANGLER, { mode: 0o755 });
  await Deno.writeTextFile(`${fake}/bin/curl`, CURL, { mode: 0o755 });
  const env = {
    PATH: `${fake}/bin:/usr/bin:/bin`,
    HOME: Deno.env.get("HOME") ?? fake,
    DENO: Deno.execPath(),
    ...(Deno.env.get("DENO_DIR") ? { DENO_DIR: Deno.env.get("DENO_DIR")! } : {}),
    DENO_NO_UPDATE_CHECK: "1",
    CLOUDFLARE_API_TOKEN: "a-stand-in",
    IO_AGREE_TRIES: "1",
    WRANGLER: `${fake}/wrangler`,
    FAKE: fake,
  };
  const run = async (script: string, args: string[] = [], more: Record<string, string> = {}) => {
    const out = await new Deno.Command("sh", { args: [`${repo}/${script}`, ...args], env: { ...env, ...more }, clearEnv: true, stdout: "piped", stderr: "piped" }).output();
    return { code: out.code, out: new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr) };
  };
  const log = async (name: string) => (await Deno.readTextFile(`${fake}/${name}`).catch(() => "")).split("\n").filter(Boolean);
  return { fake, run, log, gone: () => Deno.remove(fake, { recursive: true }) };
}

Deno.test("deploy: one build for both halves, the relay first and then the pages, whose extension vouches for the installer the relay serves; no app is served", opts, async () => {
  const w = await world();
  try {
    const r = await w.run("deploy/deploy.sh");
    assertEquals(r.code, 0, r.out.slice(-2000));
    assertEquals(await w.log("wrangler.log"), ["deploy relay-cf", "deploy site-cf"]);
    assertEquals(r.out.split("\n").filter((l) => l.startsWith("io.tgz:")).length, 1, "the package is built once");
    for (const path of Object.values(recipeFiles())) {
      const file = "./harness/locked/" + path.split("/").at(-1);
      const packed = await new Deno.Command("tar", { args: ["-xOzf", `${repo}/deploy/relay-cf/io.tgz`, file] }).output();
      assert(packed.success && new TextDecoder().decode(packed.stdout) === await Deno.readTextFile(path), file);
    }
    const sha = (await new Deno.Command("sha256sum", { args: [`${repo}/deploy/relay-cf/install.sh`], stdout: "piped" }).output()).stdout;
    const want = new TextDecoder().decode(sha).split(" ")[0];
    assert(r.out.includes(`is the installer the extension vouches for (${want}), and it is kept by its hash`), r.out.slice(-600));
    // (asked for as the extension's lines ask for it, by its hash, and as the latest, which lines handed out before ask for)
    assertEquals([...new Set((await w.log("curl.log")).map((u) => u.replace(/\?.*$/, "").replace(/^https:\/\/[^/]+/, "")))], [`/relay/install/${want}.sh`, "/relay/install.sh"]);
    // the page for recovering a name gives the line the extension gives: the installer of the day asked for by its
    // hash, its words printed where the relay says no, and then held to that hash
    const recover = await Deno.readTextFile(`${repo}/deploy/site-cf/dist/home/recover/index.html`);
    const line = recover.match(/<pre class="line" data-line>(.*?)<\/pre>/)?.[1] ?? "";
    assert(line.includes(`/relay/install/${want}.sh) &amp;&amp; { [ &quot;$c&quot; = 200 ] || { tr -cd '\\11\\12\\40-\\176' &lt; &quot;$d/install.sh&quot;; false; }; }`) && line.includes(`echo &quot;${want}  $d/install.sh&quot; | sha256sum -c -`) && line.includes("IO_RECOVER=<b data-name>you</b>"), line);
    assertEquals(await Deno.readTextFile(`${w.fake}/retired.json`), "[]\n", "the relay is built with the deployment's list of retired hashes");
    // until the extension is in the browsers' stores, its two packages beside the pages, for a person to add by hand:
    // each is the extension for this deployment, and vouches for the installer built here; the page that says how
    // names each one's checksum, and so does the page at Io's own address, for a browser without the extension
    const ext = `${repo}/deploy/site-cf/dist/home/extension`, page = await Deno.readTextFile(`${ext}/index.html`);
    const add = await Deno.readTextFile(`${repo}/deploy/site-cf/dist/home/app/index.html`);
    for (const pkg of ["io-chrome.zip", "io-firefox.zip"]) {
      const bytes = await Deno.readFile(`${ext}/${pkg}`), sum = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
      assert(page.includes(`href="${pkg}"`) && page.includes(sum), `the page offers ${pkg} with its checksum`);
      assert(add.includes(`href="../extension/${pkg}"`) && add.includes(sum), `the page at Io's own address offers ${pkg} with its checksum`);
      const files = new Map(unzip(bytes).map(({ name, data }) => [name, data]));
      const read = (path: string) => new TextDecoder().decode(files.get(path));
      assert(read("app.js").includes(want), `${pkg} vouches for the installer built here`);
      assertEquals(JSON.parse(read("manifest.json")).version, VERSION);
      for (const name of ["LICENSE", "licenses/noble-ciphers.txt", "licenses/noble-curves.txt", "licenses/noble-hashes.txt", "licenses/noble-post-quantum.txt", "licenses/PQCrypto-LWEKE.txt"]) {
        assertEquals(read(name), await Deno.readTextFile(`${repo}/${name}`), `${pkg} includes ${name}`);
      }
      assertEquals(read("licenses/webpqc-hqc.txt"), await Deno.readTextFile(`${repo}/src/core/hqc/LICENSE`));
      assertEquals(read("fonts/LICENSE-source-serif-4.txt"), await Deno.readTextFile(`${repo}/licenses/source-serif-4.txt`));
    }
    for (const guide of [page, add]) {
      assert(guide.includes("chrome://extensions") && guide.includes("about:debugging"), "both manual installation guides work without JavaScript");
      assert(guide.includes(`Io ${VERSION}`), "identify the current build on both installation pages");
      assert(guide.includes(`/releases/tag/v${VERSION}"`) && guide.includes("SHA256SUMS") && guide.includes("cyber/#app"));
      assert(!guide.includes("{{"), "all partials and deployment settings were resolved");
      assert(guide.includes("Connect this browser") && !guide.includes("Create a pairing link"));
    }
    assert(page.includes('id="link"') && page.includes("io connect") && add.includes('href="/extension/#link"'));
    assert(recover.includes("Recover a workspace") && recover.includes("io pair") && recover.includes("Copy enrollment note"));
    const home = await Deno.readTextFile(`${repo}/deploy/site-cf/dist/home/index.html`);
    assert(home.includes('data-view="mont-saint-michel"') && home.includes('href="./places/stone.json"'));
    const bridge = await Deno.readTextFile(`${repo}/deploy/site-cf/dist/scenes/crossing.html`);
    assert(bridge.includes('data-view="crossing"') && bridge.includes("Film credits"));
    const style = await Deno.readTextFile(`${repo}/deploy/site-cf/dist/home/home.css`);
    assert(home.includes("data-send") && home.includes("data-claim") && home.includes("Still thinking or have a question about Io?") && home.includes("home.js?v="));
    const { domain } = await deployment();
    const address = `you.${domain}`;
    assert(!home.includes("{{") && !home.includes("scene-light.webp"), "the homepage has real markup for the workspace");
    assert(!style.includes("kiln-page.webp") && !home.includes("kiln-page.webp"));
    for (const file of ["golden-gate-day.webp", "golden-gate-night.webp"]) {
      assert(style.includes(`img/${file}`) && (await Deno.stat(`${repo}/deploy/site-cf/dist/home/img/${file}`)).size > 0, file);
    }
    const film = await Deno.readTextFile(`${repo}/deploy/site-cf/dist/home/film.js`);
    assert(bridge.includes("film.js?v=") && !bridge.includes("film-toggle"));
    assertEquals(bridge.match(/<video [^>]*preload="none"[^>]*>/g)?.length, 2);
    assert(!/<video [^>]*(?:autoplay|loop)/.test(bridge), "play once only when motion and data preferences allow it");
    assert(!/<video [^>]*src=|<source /.test(bridge), "the still loads with no video request");
    for (const hour of ["day", "night"]) {
      for (const ext of [".webp", ".webm", ".mp4", "-phone.webp", "-phone.webm", "-phone.mp4"]) {
        const asset = `img/golden-gate-${hour}${ext}`;
        assert((ext.endsWith(".webp") ? style : film).includes(asset + "?v="), asset);
        assert((await Deno.stat(`${repo}/deploy/site-cf/dist/home/${asset}`)).size > 0, asset);
      }
    }
    const previews = await Deno.readTextFile(`${repo}/deploy/site-cf/dist/home/places.css`);
    assert(!/giza|oia|mount-fuji/.test(previews));
    assert(!/preview-window|data-restore-window|data-open-guide|prompt-menu|Get started|How it works|data-mode/.test(home));
    const shareImage = home.match(/<meta property="og:image" content="([^"]+)"/)?.[1];
    assert(shareImage && shareImage.startsWith(`https://${domain}/img/`) && shareImage.endsWith(".png"));
    const png = await Deno.readFile(`${repo}/deploy/site-cf/dist/home${new URL(shareImage).pathname}`);
    const header = new DataView(png.buffer, png.byteOffset, png.byteLength);
    assertEquals([header.getUint32(0), header.getUint32(16), header.getUint32(20)], [0x89504e47, 1200, 630]);
    const checkHomepage = (page: string) => {
      const head = page.split("</head>")[0];
      assert(head.includes(`<meta property="og:url" content="https://${domain}/">`));
      assert(head.includes(`<meta property="og:image" content="${shareImage}">`));
      assert(head.includes('<meta name="twitter:card" content="summary_large_image">'));
      assert(head.includes(`<meta name="twitter:image" content="${shareImage}">`));
      assert(/class="tear".*?class="workspace".*?class="story wrap".*?class="ownership wrap".*?class="start"/s.test(page));
      for (const chapter of ["desktop", "agents", "browser", "host"]) {
        assert(page.includes(`data-chapter="${chapter}"`) && page.includes(`data-scene="${chapter}"`));
      }
      assertEquals(page.match(/class="claim-go" type="submit">Claim<\/button>/g)?.length, 2);
      assertEquals(page.match(/<use data-os href="#os-device"/g)?.length, 2);
      assertEquals(page.split(`>${address}</bdi>`).length, 3, "desktop and compact previews show this deployment’s address");
      assert(page.includes("<title>Io · An agent of your own</title>") && !page.includes('content="noindex"'));
      assert(page.includes("film.js?v="), "all views share the scroll behavior");
      assert(page.includes("data-initial") && page.includes("data-suggest") && page.includes('for="question"'));
      assert(page.includes("On this page only, we keep prompts") && page.includes("In-app chats are excluded.") && page.includes("30 days"));
      assertEquals(page.match(/class="claim-or">or<\/span>/g)?.length, 2);
      assertEquals(page.match(/placeholder="you"/g)?.length, 2);
      assert(page.includes("Reach her from anywhere at") && page.includes("Cora’s computer"));
      assert(page.includes("Try a prompt") && page.includes('aria-label="Send prompt"'));
      assert(page.includes("data-new-chat") && page.includes("data-hex") && page.includes(`id="agents"`));
      assert(page.includes("Neon") && !page.includes("Claude Code") && page.includes("separate Linux user") && page.includes("Shared folder"));
      assert(page.includes("data-swatches") && page.includes("data-source") && page.includes("data-strip"));
      for (const name of ["io-palette", "kiln-and-clay", "lisbon-trip", "taxes-2026", "Palette.html"]) {
        assert(page.includes(name), name);
      }
      assert(!/Point Reyes|mara\.|Field guide|workshops\.html|sourdough|Cora’s desktop|yourname/.test(page));
      const image = page.includes('data-view="crossing"') ? "golden-gate" : page.match(/data-view="([a-z-]+)"/)?.[1];
      for (const hour of ["day", "night"]) assert(page.includes(`data-${hour}="./img/${image}-${hour}.webp?v=`));
      assert(page.includes("data-control") && page.includes("data-lend") && page.includes("data-run"));
      assert(!page.includes("{{"));
    };
    checkHomepage(bridge);
    const nav = home.match(/<nav class="top-nav".*?<\/nav>/s)?.[0] ?? "";
    const [links, picker] = nav.split('<div class="lang-switch"');
    assertEquals([...links.matchAll(/<a [^>]+>([^<]+)<\/a>/g)].map((m) => m[1]), ["Open Source", "Cyber"]);
    assert(picker?.includes('aria-current="true"') && picker.includes('lang="en"'));
    for (const [path, lang] of [["ru", "ru"], ["zh", "zh-Hans"]]) {
      assert(picker.includes(`href="./${path}/" hreflang="${lang}"`), lang);
      const translated = await Deno.readTextFile(`${repo}/deploy/site-cf/dist/home/${path}/index.html`);
      assert(translated.includes(`<html lang="${lang}">`) && translated.includes('href="../" hreflang="en"'));
    }
    assert(home.includes('href="./download/"') && home.includes('href="./privacy/#homepage-questions"') && home.includes("30 days"));
    const downloads = await Deno.readTextFile(`${repo}/deploy/site-cf/dist/home/download/index.html`);
    const answers = await Deno.readTextFile(`${repo}/site/io/answers.json`);
    for (const guide of [page, add, downloads, recover, answers]) {
      assert(!/\b(?:R|revision )[1-5]\b/i.test(guide), "setup and recovery guides skip retired protocol revisions");
    }
    assert(["desktop", "ios", "extension"].every((platform) => downloads.includes(`data-platform="${platform}"`)));
    for (const browser of ["chrome", "firefox"]) assert(downloads.includes(`href="../extension/io-${browser}.zip"`));
    const archive = await Deno.readTextFile(`${repo}/deploy/site-cf/dist/home/old/index.html`);
    assert(archive.includes("Your local Cloud.") && archive.includes("2026-10-18"));
    assert(!/<(?:script|form|input|button|iframe|object|embed)\b|\son\w+=|\b(?:src|srcset|href)="(?:https?:)?\/\//i.test(archive));
    assertEquals([...archive.matchAll(/<a\b[^>]*\bhref="([^"]+)"/gi)].map((m) => m[1]), ["/"]);
    for (const view of ["hero", "io-window"]) {
      for (const mode of ["light", "dark"]) {
        const file = `img/old-${view}-${mode}.webp`;
        assert(archive.includes(file) && (await Deno.stat(`${repo}/deploy/site-cf/dist/home/${file}`)).size > 0);
      }
    }
    const source = await Deno.readTextFile(`${repo}/deploy/site-cf/dist/home/open-source/index.html`);
    assert(source.includes("Ganymede") && source.includes("Apache 2.0 license") && source.includes('id="build"'));
    const project = source.match(/href="(https:\/\/github\.com\/[\w-]+\/io-mono)"/)?.[1];
    assert(project);
    for (const path of ["blob/main/LICENSE", `blob/v${VERSION}/BUILD.md`, `tree/v${VERSION}/app/ext`, `releases/tag/v${VERSION}`, "archive/refs/heads/main.zip"]) {
      assert(source.includes(`href="${project}/${path}"`));
    }
    assert(downloads.includes('href="../open-source/#build"'));
    const privacy = await Deno.readTextFile(`${repo}/deploy/site-cf/dist/home/privacy/index.html`);
    assert(privacy.includes('id="other-agents"') && privacy.includes("four prompts") && privacy.includes("six colors") && privacy.includes("Mistral 5 Nano") && !privacy.includes("Each prompt stands alone"));
    assert(privacy.includes('id="homepage-questions"') && privacy.includes("abuse classifier") && privacy.includes("Homepage prompts"));
    for (const view of ["mont-saint-michel", "landwasser"]) {
      const preview = view === "mont-saint-michel" ? home : await Deno.readTextFile(`${repo}/deploy/site-cf/dist/scenes/${view}.html`);
      checkHomepage(preview);
      assert(preview.includes(`data-view="${view}"`) && preview.includes(`data-study="${view}"`));
      const map = preview.match(/download href="\.\/places\/([\w.-]+)"/)?.[1];
      assert(map && (await Deno.stat(`${repo}/deploy/site-cf/dist/home/places/${map}`)).size > 0);
      assert(preview.includes(`<script type="module" src="./${view}.js?v=`));
      const script = await Deno.readTextFile(`${repo}/deploy/site-cf/dist/home/${view}.js`);
      assert(script.includes("./ambience.js?v="));
      for (const [, file, stamp] of script.matchAll(/(img\/[a-z0-9-]+\.webp)(\?v=[a-f0-9]{10})?/g)) {
        assert(stamp && (await Deno.stat(`${repo}/deploy/site-cf/dist/home/${file}`)).size > 0, file);
      }
      assert(preview.includes("places.css?v=") && preview.includes("data-send") && preview.includes("Scene credits"));
      assert(!preview.includes("<video") && !preview.includes("{{"));
      for (const hour of ["day", "night"]) {
        for (const ext of [".webp", "-phone.webp"]) {
          const file = `img/${view}-${hour}${ext}`;
          assert(previews.includes(file + "?v=") && (await Deno.stat(`${repo}/deploy/site-cf/dist/home/${file}`)).size > 0, file);
        }
      }
    }
    // no app: nothing of one is among what the Worker serves, and its page there holds no script but the site's own
    const served: string[] = [];
    const walk = async (d: string) => {
      for await (const e of Deno.readDir(d)) e.isDirectory ? await walk(`${d}/${e.name}`) : served.push(`${d}/${e.name}`.slice(`${repo}/deploy/site-cf/dist`.length));
    };
    await walk(`${repo}/deploy/site-cf/dist`);
    assert(!served.some((f) => f.includes("great-wall")), "the retired scene is absent in every language");
    assert(!served.some((f) => /^\/home\/(?:[0-9]\.html|mount-fuji|places\/fujiyoshida|img\/(?:giza|oia|mount-fuji)-)/.test(f)), "retired previews");
    assert(!served.some((f) => f.startsWith("/home/img/scene-")), "the rendered workspace replaces the old screenshot assets");
    assert(!served.some((f) => f.startsWith("/app/") || /\/app\.(js|css)$/.test(f)), served.filter((f) => f.includes("app")).join(", "));
    assertEquals([...add.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]), [`<script src="../site.js?v=${add.match(/site\.js\?v=([0-9a-f]+)/)![1]}" defer>`]);
  } finally {
    await w.gone();
  }
});

Deno.test("deploy: the pages deployed alone, against a relay that serves another installer, say so and fail", opts, async () => {
  const w = await world();
  try {
    await Deno.writeTextFile(`${w.fake}/served`, "#!/bin/sh\n# the installer of the release before\n");
    const r = await w.run("deploy/site-cf/deploy.sh");
    assert(r.code !== 0 && r.out.includes("is not the installer the extension vouches for") && r.out.includes("deploy/deploy.sh"), r.out.slice(-1200));
    assertEquals(await w.log("wrangler.log"), ["deploy site-cf"]);
  } finally {
    await w.gone();
  }
});

Deno.test("deploy: retire.sh adds a hash to the deployment's file, sorted and none twice, refuses the installer and the package this tree builds now, and says that the relay's next deploy applies it; the relay's deploy is built with that list, and a release that is itself retired is not deployed", opts, async () => {
  const w = await world();
  try {
    // (a copy of the deployment this repository carries: the installer is built for it as a deploy builds it)
    const file = `${w.fake}/deployment.json`, original = await Deno.readTextFile(`${repo}/deploy/deployment.json`);
    await Deno.writeTextFile(file, original);
    const retired = async () => (JSON.parse(await Deno.readTextFile(file)).retired as { sha256: string; why: string }[]).map((r) => [r.sha256, r.why]);
    const by = (sha: string, why: string) => w.run("deploy/retire.sh", [sha, why], { IO_DEPLOYMENT: file });
    const a = "a".repeat(64), b = "b".repeat(64);
    let r = await by(b, "it set up a workspace whose disk others on the computer could read");
    assert(r.code === 0 && r.out.includes(`${b} is retired in ${file}`) && r.out.includes("The relay's next deploy applies it"), r.out);
    r = await by(a.toUpperCase(), "  a package that did not start on Linux 6.18  ");
    assertEquals([r.code, await retired()], [0, [[a, "a package that did not start on Linux 6.18"], [b, "it set up a workspace whose disk others on the computer could read"]]], r.out);
    // every other byte of the file is as it was
    assertEquals((await Deno.readTextFile(file)).replace(/"retired": \[[\s\S]*?\n {2}\]/, '"retired": []'), original);
    const sum = async (f: string) => new TextDecoder().decode((await new Deno.Command("sha256sum", { args: [`${repo}/deploy/relay-cf/${f}`], stdout: "piped" }).output()).stdout).split(" ")[0];
    const latest = { installer: await sum("install.sh"), package: await sum("io.tgz") };
    for (const [sha, says] of [[a, "is retired already"], [latest.installer, "is the installer this tree builds now: retiring it would stop every new setup"], [latest.package, "is the package this tree builds now"], ["abc", "the hash is not a SHA-256"]]) {
      const before = await Deno.readTextFile(file);
      r = await by(sha, "a reason");
      assert(r.code !== 0 && r.out.includes(says) && r.out.includes("othing was changed"), r.out);
      assertEquals(await Deno.readTextFile(file), before, `${sha}: nothing was changed`);
    }
    r = await by(b.replace("b", "c"), "");
    assert(r.code !== 0 && r.out.includes("the reason is not a few plain words"), r.out);
    // the relay's next deploy applies it: the Worker is built with the list, as it stands in the file
    r = await w.run("deploy/relay-cf/deploy.sh", [], { IO_DEPLOYMENT: file, IO_PACKAGE_BUILT: "1" });
    assertEquals([r.code, (JSON.parse(await Deno.readTextFile(`${w.fake}/retired.json`)) as { sha256: string }[]).map((x) => x.sha256)], [0, [a, b]], r.out);
    // and a release whose own installer is in the list (put there by hand: retire.sh refuses it) is not deployed
    await Deno.writeTextFile(file, retire(await Deno.readTextFile(file), { sha256: latest.installer, why: "by hand", at: "2026-12-02T12:00:00Z" }));
    r = await w.run("deploy/relay-cf/deploy.sh", [], { IO_DEPLOYMENT: file, IO_PACKAGE_BUILT: "1" });
    assert(r.code !== 0 && r.out.includes(`the install.sh built here (${latest.installer}) is retired in the deployment's file: every new setup would stop there`), r.out);
    assertEquals(await w.log("wrangler.log"), ["deploy relay-cf"], "the first deploy only");
  } finally {
    await w.gone();
  }
});
