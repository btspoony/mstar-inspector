import path from "node:path";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { APP_ASSET_CACHE_CONTROL } from "./src/spa/routes";
import { CSP_STATIC, SECURITY_HEADERS } from "./src/worker/security-headers";

const spaRoot = fileURLToPath(new URL("./src/spa", import.meta.url));
/** The module's single public entry; the alias resolves to this file, not the directory. */
const designSystemPath = fileURLToPath(new URL("./src/design-system/index.ts", import.meta.url));
/**
 * `src/i18n/t.ts` seeds its synchronous fallback (unit tests, scripts) from
 * `./fallback`. The browser entry awaits its active-locale chunk before the
 * first render, so the client build swaps in an empty module: the fallback's
 * dictionaries never enter the initial JS graph.
 */
const i18nFallbackStubPath = fileURLToPath(new URL("./src/i18n/fallback.stub.ts", import.meta.url));

/**
 * The hashed bundle is served straight from the Workers assets edge
 * (route-scoped run_worker_first), so its immutable policy ships with the
 * static output instead of a Worker response. Workers assets run matching
 * `_headers` rules in byte order (`/*` before `/app-assets/*`) and comma-join
 * a header applied twice, so the two rules must not share a header name: the
 * security headers live only in `/*`, and `/app-assets/*` only adds the
 * immutable Cache-Control.
 */
export function appAssetHeadersContent(): string {
  return [
    "/app-assets/*",
    `  Cache-Control: ${APP_ASSET_CACHE_CONTROL}`,
    "",
    "/*",
    `  X-Content-Type-Options: ${SECURITY_HEADERS["x-content-type-options"]}`,
    `  X-Frame-Options: ${SECURITY_HEADERS["x-frame-options"]}`,
    `  Referrer-Policy: ${SECURITY_HEADERS["referrer-policy"]}`,
    `  Content-Security-Policy: ${CSP_STATIC}`,
    "",
  ].join("\n");
}

export function copyAppStaticAssets(outDir: string): void {
  const assetDir = path.join(outDir, "app-assets");
  mkdirSync(assetDir, { recursive: true });
  copyFileSync(fileURLToPath(new URL("./src/spa/icon.svg", import.meta.url)), path.join(assetDir, "favicon-l3b.svg"));
  copyFileSync(
    fileURLToPath(new URL("./src/spa/assets/fonts/outfit-latin-variable.woff2", import.meta.url)),
    path.join(assetDir, "outfit-latin-variable.woff2"),
  );
}

function appAssetHeaders(): Plugin {
  return {
    name: "mstar-app-assets-headers",
    apply: "build",
    writeBundle(options) {
      if (!options.dir) return;
      writeFileSync(path.join(options.dir, "_headers"), appAssetHeadersContent());
      copyAppStaticAssets(options.dir);
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), appAssetHeaders()],
  resolve: {
    alias: [
      // Single door into the design system: the module's own index.ts. A
      // regex anchored to the bare specifier, not the usual object form — an
      // object key `@design-system` matches `@design-system/tokens` too, so a
      // deep import that fails typecheck would still resolve in the dev server
      // and the build. With the anchor it falls through to real resolution and
      // fails, which is what the boundary test asserts statically.
      { find: /^@design-system$/, replacement: designSystemPath },
      { find: /^@\//, replacement: `${spaRoot}/` },
      { find: /^\.\/fallback$/, replacement: i18nFallbackStubPath },
    ],
  },
  root: "src/spa",
  publicDir: false,
  base: "/",
  build: {
    outDir: "../../dist/spa",
    emptyOutDir: true,
    // `/app-assets`, not `/assets`: the marketing Worker owns `/` on this
    // hostname, so the bundle must not compete for the path Vite defaults to.
    assetsDir: "app-assets",
    rollupOptions: {
      // Two documents, one hashed `/app-assets` bucket (`base` stays "/"): the
      // workspace shell and the hidden admin console. The console document is
      // answered only by the gated admin sub-app (`src/admin/index.ts`).
      input: {
        main: path.resolve(spaRoot, "index.html"),
        admin: path.resolve(spaRoot, "admin.html"),
      },
    },
  },
});
