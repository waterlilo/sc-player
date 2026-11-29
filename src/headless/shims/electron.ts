import { createCipheriv, createDecipheriv, pbkdf2Sync } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Minimal Electron runtime replacement for running sc player's main-process SoundCloud client, local library stores and
 * two-way vault sync as a headless Node.js daemon (no X11/Wayland, no Chromium binary).
 */

declare const __APP_VERSION__: string | undefined;

if (!process.versions.chrome) {
  (process.versions as Record<string, string>).chrome = "136.0.7103.49";
}

const DATA_DIR = resolve(process.env.SCPLAYER_DATA_DIR || "./data-headless");
mkdirSync(DATA_DIR, { recursive: true });

// If SCPLAYER_PROXY is configured, expose it through standard proxy env vars so Node 24's built-in fetch
// (with NODE_USE_ENV_PROXY=1) routes SoundCloud traffic through it without extra dependencies.
const configuredProxy = process.env.SCPLAYER_PROXY?.trim() || "";
if (configuredProxy) {
  process.env.HTTPS_PROXY ??= configuredProxy;
  process.env.HTTP_PROXY ??= configuredProxy;
}

/**
 * Compatible with Chromium's Linux "basic_text" safeStorage format ("v10" + AES-128-CBC) by default so a headless
 * container can read an existing Linux profile, or keyed with SCPLAYER_SECRET_KEY when a deployment sets its own secret.
 */
const SECRET_PASSPHRASE = process.env.SCPLAYER_SECRET_KEY || "peanuts";
const KEY = pbkdf2Sync(SECRET_PASSPHRASE, "saltysalt", 1, 16, "sha1");
const IV = Buffer.alloc(16, 0x20);
const PREFIX = Buffer.from("v10", "ascii");

export const safeStorage = {
  getSelectedStorageBackend: () => "basic_text" as const,
  setUsePlainTextEncryption: (_use: boolean) => undefined,
  isEncryptionAvailable: () => true,
  encryptString(plain: string): Buffer {
    const cipher = createCipheriv("aes-128-cbc", KEY, IV);
    return Buffer.concat([PREFIX, cipher.update(plain, "utf8"), cipher.final()]);
  },
  decryptString(encrypted: Buffer): string {
    if (encrypted.length < 3 || encrypted.subarray(0, 3).toString("ascii") !== "v10") {
      throw new Error("Unsupported safeStorage prefix");
    }
    const decipher = createDecipheriv("aes-128-cbc", KEY, IV);
    return Buffer.concat([decipher.update(encrypted.subarray(3)), decipher.final()]).toString("utf8");
  },
};

interface StoredCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
}

const cookieJar = new Map<string, StoredCookie>();

async function sessionFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (init?.credentials === "include") {
    const oauth = cookieJar.get("oauth_token");
    if (oauth?.value && !headers.has("cookie")) {
      headers.set("cookie", `oauth_token=${oauth.value}`);
    }
  }
  return fetch(input, {
    ...init,
    headers,
    signal: init?.signal ?? AbortSignal.timeout(20_000),
  });
}

async function netFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  return fetch(input, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(25_000),
  });
}

const sessionInstance = {
  fetch: sessionFetch,
  setProxy: async () => undefined,
  closeAllConnections: async () => undefined,
  clearStorageData: async () => {
    cookieJar.clear();
  },
  clearCache: async () => undefined,
  cookies: {
    async get(filter: { name?: string }) {
      if (filter?.name) {
        const c = cookieJar.get(filter.name);
        return c ? [c] : [];
      }
      return [...cookieJar.values()];
    },
    async set(c: StoredCookie) {
      cookieJar.set(c.name, { name: c.name, value: c.value, domain: c.domain, path: c.path });
    },
    on: () => undefined,
    removeListener: () => undefined,
  },
};

export const session = {
  defaultSession: sessionInstance,
  fromPartition: (_partition: string) => sessionInstance,
};

export const net = {
  fetch: netFetch,
  request: () => {
    throw new Error("net.request is not used in headless mode");
  },
};

export const app = {
  isPackaged: false,
  isReady: () => true,
  getVersion: () => (typeof __APP_VERSION__ === "string" && __APP_VERSION__ ? __APP_VERSION__ : "2.4.0"),
  getPath(name: string): string {
    switch (name) {
      case "userData":
      case "appData":
        return DATA_DIR;
      case "logs":
        return join(DATA_DIR, "logs");
      default:
        return "/tmp";
    }
  },
  setPath: () => undefined,
  on: () => undefined,
  quit: () => undefined,
};

export class BrowserWindow {
  webContents = {
    isDestroyed: () => true,
    setWindowOpenHandler: () => undefined,
    capturePage: async () => ({
      resize: () => ({ toJPEG: () => Buffer.alloc(0) }),
      getSize: () => ({ width: 0, height: 0 }),
    }),
  };
  isVisible() {
    return false;
  }
  isMinimized() {
    return true;
  }
  isFocused() {
    return false;
  }
  focus() {}
  on() {
    return this;
  }
  loadURL() {
    return Promise.resolve();
  }
}

export class Notification {
  static isSupported() {
    return false;
  }
  on() {
    return this;
  }
  show() {}
}

export const nativeImage = {
  createFromBuffer: () => ({}),
  createEmpty: () => ({}),
};

export const shell = {
  openExternal: async () => undefined,
  openPath: async () => "",
  showItemInFolder: () => undefined,
};

export const powerMonitor = {
  on: () => undefined,
};
