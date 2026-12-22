// Types used by the DOM-only branches in store.ts and press.ts when the host tests
// import the browser's Session. Tests exercise in-memory storage and carried presses.
export {};
declare global {
  interface IDBDatabase {
    objectStoreNames: Iterable<string>;
    deleteObjectStore(name: string): void;
    createObjectStore(name: string): unknown;
    close(): void;
    onclose: (() => void) | null;
    onversionchange: (() => void) | null;
    transaction(name: string, mode: "readonly" | "readwrite"): {
      objectStore(name: string): {
        get(key: string): { result: unknown; onsuccess: (() => void) | null };
        put(value: unknown, key: string): unknown;
        delete(key: string | object): unknown;
      };
      error: Error | null;
      oncomplete: (() => void) | null;
      onerror: (() => void) | null;
      onabort: (() => void) | null;
      abort(): void;
    };
  }
  var indexedDB: {
    open(name: string, version: number): {
      result: IDBDatabase;
      error: Error | null;
      onupgradeneeded: (() => void) | null;
      onsuccess: (() => void) | null;
      onerror: (() => void) | null;
      onblocked: (() => void) | null;
    };
  };
  var IDBKeyRange: { bound(lower: string, upper: string): object };
  interface Navigator {
    storage?: { persist?: () => Promise<boolean> };
  }
  interface WorkerNavigator {
    storage?: { persist?: () => Promise<boolean> };
  }
  type Element = EventTarget;
  interface HTMLElement extends EventTarget {
    isConnected: boolean;
    getBoundingClientRect(): { left: number; top: number; width: number; height: number };
    dataset: Record<string, string>;
    addEventListener(type: "pointerdown" | "click", listener: (event: Event & { isPrimary: boolean; button: number; detail: number }) => void): void;
    addEventListener(...args: Parameters<EventTarget["addEventListener"]>): void;
  }
  function addEventListener(type: "keydown", listener: (event: Event & { repeat: boolean }) => void, capture: boolean): void;
  function requestAnimationFrame(f: () => void): void;
}
