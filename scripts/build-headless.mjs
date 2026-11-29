// Bundles the headless HTTP daemon (src/headless/server.ts) into a single self-contained ESM file
// (out/headless/server.mjs) that runs on plain Node 24 without Electron or runtime node_modules.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "vite";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));

function builtinProxy() {
  try {
    const c = JSON.parse(readFileSync("proxy.local.json", "utf8"));
    if (typeof c.host !== "string" || typeof c.username !== "string" || typeof c.password !== "string") return null;
    return {
      scheme: c.scheme === "http" ? "http" : "https",
      host: c.host,
      port: typeof c.port === "number" ? c.port : 443,
      username: c.username,
      password: c.password,
      secret: typeof c.secret === "string" && /^[\w.-]+$/.test(c.secret) ? c.secret : null,
    };
  } catch {
    return null;
  }
}

function serverApi() {
  try {
    const c = JSON.parse(readFileSync("server.local.json", "utf8"));
    return typeof c.api === "string" && /^https:\/\/[\w.-]+(:\d+)?$/.test(c.api) ? c.api : null;
  } catch {
    return null;
  }
}

const uiStubs = resolve("src/headless/shims/ui-stubs.ts");

await build({
  configFile: false,
  plugins: [
    {
      name: "headless-ui-stubs",
      enforce: "pre",
      resolveId(id) {
        if (/(?:^|\/)(?:windows\/main-window|system\/(?:background|tray))(?:\.ts)?$/.test(id)) return uiStubs;
        return null;
      },
    },
  ],
  resolve: {
    alias: [
      { find: /^electron$/, replacement: resolve("src/headless/shims/electron.ts") },
      { find: "@shared", replacement: resolve("src/shared") },
    ],
  },
  define: {
    __SC_PROXY__: JSON.stringify(builtinProxy()),
    __SC_API__: JSON.stringify(serverApi()),
    __APP_VERSION__: JSON.stringify(version),
  },
  ssr: {
    target: "node",
    noExternal: true,
  },
  build: {
    ssr: resolve("src/headless/server.ts"),
    outDir: resolve("out/headless"),
    emptyOutDir: true,
    target: "node22",
    rolldownOptions: {
      external: [/^node:/],
      output: {
        format: "esm",
        entryFileNames: "server.mjs",
      },
    },
  },
});
