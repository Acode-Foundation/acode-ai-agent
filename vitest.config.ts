import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  define: {
    ELO_PUBLISHER_ID: '"test-publisher"',
    ELO_AD_UNIT_ID: '"test-unit"',
    ELO_IOS_AD_UNIT_ID: '""',
  },
  resolve: {
    // Mirrors the tsconfig paths: the package's exports map does not expose its VM runtime.
    alias: [
      {
        find: /^pi-codemode-internal\/(.*)$/,
        replacement: fileURLToPath(
          new URL("./node_modules/@earendil-works/pi-codemode/dist/runtime/$1.js", import.meta.url),
        ),
      },
    ],
  },
  test: {
    // Elo's browser ESM uses extensionless relative imports, resolved by esbuild in production.
    server: { deps: { inline: ["@elo-ads/web-sdk"] } },
    include: ["tests/**/*.test.ts"],
    environment: "node",
  },
});
