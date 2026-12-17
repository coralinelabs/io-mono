// The workspace's desktop, as the door sets it up in the machine (SPEC §12): its folders at each start of the machine,
// what it needs from Debian before its service's first start, the rules of its browser, and how its service is
// started (src/inside/screen.ts, as desk). The door keeps that service running (main.ts); this is what it is told.
import type { Sandbox } from "./sandbox.ts";
import { SERVICES } from "./workspace/seed.ts";

/** Where the desktop is in the machine: its own folder (desk's alone), and its service's two sockets. */
export const DESKTOP = {
  dir: "/run/io-desk",
  person: SERVICES.desktop.path, // (the door's way in, through Io's agent in the machine)
  agent: "/run/io-desktop/desktop.sock", // (the person's own agent's: the folder is desk's and cora's group's)
} as const;

// What the desktop asks of the machine (Debian's names): the X server that serves its screen over RFB, the window
// manager, the dock and what sets the wallpaper, the browser and its fonts, the terminal and the files, what makes its
// pictures (cjpeg), what reads it as text (the accessibility bus, and Python's way to it), and how Io's agent there
// opens the service's socket as desk (socat; the image has it).
export const DESKTOP_NEEDS = "tigervnc-standalone-server openbox tint2 xwallpaper firefox-esr fonts-dejavu-core lxterminal pcmanfm " +
  "libjpeg-turbo-progs at-spi2-core python3-gi gir1.2-atspi-2.0 socat";

// The rules the desktop's browser reads at each start (root's: no user of the machine changes them). It starts logged
// out; what the person signs into is kept, and nothing else is: no passwords kept, no developer tools (which show a
// site's cookies), no about:config, no add-ons, no first-run or what's-new pages, no telemetry or studies.
export const BROWSER_RULES = {
  policies: {
    DisableTelemetry: true, DisableFirefoxStudies: true, DisablePocket: true, DisableFeedbackCommands: true, DisableProfileImport: true,
    DisableSetDesktopBackground: true, DisableDeveloperTools: true, BlockAboutConfig: true, BlockAboutProfiles: true,
    DontCheckDefaultBrowser: true, OverrideFirstRunPage: "", OverridePostUpdatePage: "", NoDefaultBookmarks: true,
    OfferToSaveLogins: false, PasswordManagerEnabled: false, AutofillCreditCardEnabled: false, AutofillAddressEnabled: false,
    ExtensionSettings: { "*": { installation_mode: "blocked" } }, ExtensionUpdate: false,
    UserMessaging: { SkipOnboarding: true, ExtensionRecommendations: false, FeatureRecommendations: false, MoreFromMozilla: false, UrlbarInterventions: false, Locked: true },
    FirefoxHome: { SponsoredTopSites: false, SponsoredPocket: false, Pocket: false, Locked: true },
    Permissions: { Camera: { BlockNewRequests: true }, Microphone: { BlockNewRequests: true }, Location: { BlockNewRequests: true }, Notifications: { BlockNewRequests: true } },
  },
};

/** At each start of the machine (its /run is in memory): the desktop's own folder, and its service's for the agent. */
export async function desktopFolders(root: Sandbox): Promise<void> {
  const made = await root.spawn(["/bin/sh", "-c", `install -d -o desk -g desk -m 0700 ${DESKTOP.dir} && install -d -o desk -g cora -m 2750 /run/io-desktop`]).output();
  if (!made.success) throw new Error("the workspace's desktop could not be given its folders");
}

/**
 * Before the desktop's service starts: what the desktop needs is put into the machine, once, by root (from Debian,
 * through the gateway), and the browser's rules at each start.
 */
export async function desktopNeeds(root: Sandbox): Promise<void> {
  const script = `export DEBIAN_FRONTEND=noninteractive
if [ ! -e /var/lib/io/desktop-ready ]; then
  # (a list of Debian's that could not be fetched is no list to install from: said as what it is, and not as the
  # packages apt then does not find)
  apt-get -q -y -o APT::Update::Error-Mode=any update > /dev/null || { echo "Debian could not be reached from the machine" >&2; exit 1; }
  apt-get -q -y install --no-install-recommends ${DESKTOP_NEEDS} > /dev/null && touch /var/lib/io/desktop-ready || exit 1
fi
install -d -m 0755 /usr/share/firefox-esr/distribution && cat > /usr/share/firefox-esr/distribution/policies.json`;
  const p = root.spawn(["/bin/sh", "-c", script]);
  await p.write!(new TextEncoder().encode(JSON.stringify(BROWSER_RULES) + "\n"));
  await p.end!();
  const done = await p.output();
  if (!done.success) throw new Error("what the workspace's desktop needs could not be installed in the machine (it comes from Debian, through the gateway): " + new TextDecoder().decode(done.stderr).trim().slice(-200));
}

/**
 * What a service needs first, asked for until it is had (SPEC §12: a workspace that cannot reach Debian has no desktop
 * until it can). The function this gives asks once and settles as that asking does, so that whoever starts the
 * service goes on either way; an asking that failed is made again by itself, after 4 s and then twice as long each
 * time, a minute at most (the wait a program that stopped is started again with), each time saying that it could not
 * and when it asks next, until it is had. Before each of those the workspace is waited for (`ready`), and a new
 * asking (the service is started again) ends what an earlier one left trying: one goes on, not two.
 */
export function untilHad(
  needs: () => Promise<void>,
  o: { ready: () => Promise<void>; said: (line: string) => void; had?: string; first?: number; most?: number },
): () => Promise<void> {
  let turn = 0;
  return async () => {
    const mine = ++turn, most = o.most ?? 60_000;
    let wait = o.first ?? 4000;
    const later = (e: unknown) => `${String((e as Error)?.message ?? e)}; it is asked for again in ${wait / 1000} s`;
    const again = () => {
      // (a timer of this keeps no door running that is about to end)
      Deno.unrefTimer(setTimeout(async () => {
        await o.ready().catch(() => {});
        if (mine !== turn) return;
        try {
          await needs();
          if (mine === turn && o.had) o.said(o.had);
        } catch (e) {
          if (mine !== turn) return;
          wait = Math.min(wait * 2, most);
          o.said(later(e));
          again();
        }
      }, wait));
    };
    try {
      await needs();
    } catch (e) {
      if (mine === turn) again();
      throw new Error(later(e));
    }
  };
}

/**
 * The desktop's service, as desk starts it: no network but its two sockets and the X server's, and at the desktop's
 * end every other program of desk's is ended with it (desk runs nothing else).
 */
export function desktopService(deno: string, opt = "/opt/io"): string[] {
  return [
    deno, "run", "--quiet", `--allow-net=unix:${DESKTOP.person},unix:${DESKTOP.agent},unix:${DESKTOP.dir}/rfb.sock`, "--allow-run", "--allow-read",
    "--allow-write", "--allow-env", `${opt}/screen.ts`, "--person", DESKTOP.person, "--agent", DESKTOP.agent, "--look", `${opt}/look.py`, "--sweep",
  ];
}
