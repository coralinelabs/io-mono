// The little of a browser's extension API that the background and the opener use, as both Chromium and Firefox have
// it: `browser` where there is one (Firefox), else `chrome`, with calls that answer by a promise. What only one of
// them has is marked as such (optional), and is looked for before it is used.

export interface Tab {
  id?: number;
  windowId?: number;
  url?: string; // without the "tabs" permission: told only for the extension's own pages (and, on Firefox, the sites granted)
  title?: string;
  active?: boolean;
  incognito?: boolean;
  openerTabId?: number;
  status?: string;
  groupId?: number;
}

/** Who sent a message, or opened a port, as the browser says it (never as the message says it). */
export interface Sender {
  id?: string;
  url?: string;
  frameId?: number;
  tab?: Tab;
}

/** A port of the browser's between one of the extension's pages and its background. */
export interface Port {
  name: string;
  sender?: Sender;
  postMessage(m: unknown): void;
  onMessage: { addListener(f: (m: unknown, port: Port) => void): void };
  onDisconnect: { addListener(f: (port: Port) => void): void };
  disconnect(): void;
}

type Listener<F> = { addListener(f: F): void; removeListener?(f: F): void };

export interface Api {
  runtime: {
    id: string;
    getURL(path: string): string;
    sendMessage(message: unknown): Promise<unknown>;
    onMessage: Listener<(message: unknown, sender: Sender) => unknown>;
    onConnect: Listener<(port: Port) => void>;
    onStartup: Listener<() => void>;
    onInstalled: Listener<() => void>;
    getPlatformInfo(): Promise<unknown>;
  };
  tabs: {
    query(which: { active?: boolean; lastFocusedWindow?: boolean; windowType?: string }): Promise<Tab[]>;
    get(id: number): Promise<Tab>;
    create(tab: { url: string; active?: boolean; windowId?: number; openerTabId?: number }): Promise<Tab>;
    update(id: number, to: { url?: string; active?: boolean }): Promise<Tab>;
    goBack(id: number): Promise<void>;
    group?(o: { tabIds: number[]; groupId?: number; createProperties?: { windowId?: number } }): Promise<number>;
    ungroup?(ids: number[]): Promise<void>;
    onCreated: Listener<(tab: Tab) => void>;
    onRemoved: Listener<(id: number) => void>;
    onUpdated: Listener<(id: number, change: { url?: string; status?: string }, tab: Tab) => void>;
    captureTab?(id: number, o: { format: "jpeg"; quality: number; scale?: number }): Promise<string>; // Firefox
  };
  windows?: {
    update(id: number, to: { focused: boolean }): Promise<unknown>;
    getLastFocused(o?: { windowTypes?: string[] }): Promise<{ id?: number; incognito?: boolean; type?: string }>;
    get(id: number): Promise<{ id?: number; incognito?: boolean; type?: string }>;
  };
  action: {
    onClicked: Listener<() => void>;
    setBadgeText(o: { text: string }): Promise<void>;
    setBadgeBackgroundColor(o: { color: string }): Promise<void>;
    setTitle(o: { title: string }): Promise<void>;
  };
  storage?: { session: { get(k: string): Promise<Record<string, unknown>>; set(v: Record<string, unknown>): Promise<void>; remove(k: string): Promise<void> } };
  notifications?: {
    create(id: string, o: { type: "basic"; iconUrl: string; title: string; message: string }): Promise<string>;
    clear(id: string): Promise<boolean>;
    onClicked: Listener<(id: string) => void>;
  };
  commands?: { onCommand: Listener<(name: string) => void> };
  tabGroups?: { update(id: number, o: { title?: string; color?: string; collapsed?: boolean }): Promise<unknown> };
  // Chromium: the debugger (cdp.ts)
  debugger?: {
    attach(t: { tabId: number }, version: string): Promise<void>;
    detach(t: { tabId: number }): Promise<void>;
    sendCommand(t: { tabId: number }, method: string, params?: Record<string, unknown>): Promise<unknown>;
    getTargets(): Promise<{ tabId?: number; type: string; url: string; title: string; attached: boolean }[]>;
    onEvent: Listener<(t: { tabId?: number }, method: string, params?: unknown) => void>;
    onDetach: Listener<(t: { tabId?: number }, why: string) => void>;
  };
  // Firefox: content scripts and the sites the person grants (scripted.ts)
  scripting?: {
    executeScript(o: { target: { tabId: number }; files?: string[]; func?: (...a: never[]) => unknown; args?: unknown[] }): Promise<{ result?: unknown; error?: unknown }[]>;
    registerContentScripts(s: { id: string; js: string[]; matches: string[]; excludeMatches?: string[]; runAt: string; persistAcrossSessions?: boolean }[]): Promise<void>;
    unregisterContentScripts(o: { ids: string[] }): Promise<void>;
    getRegisteredContentScripts(o: { ids: string[] }): Promise<unknown[]>;
  };
  permissions?: {
    contains(p: { origins?: string[] }): Promise<boolean>;
  };
  sidePanel?: { setPanelBehavior?(o: { openPanelOnActionClick: boolean }): Promise<void> };
}

const g = globalThis as { browser?: Api; chrome?: Api };
export const api: Api = (g.browser ?? g.chrome)!;
