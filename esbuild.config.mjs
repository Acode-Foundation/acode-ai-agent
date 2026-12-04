import * as esbuild from "esbuild";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";

try {
  process.loadEnvFile?.(".env.local");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

function serveUrls(hosts, port) {
  const names = new Set(
    (hosts?.length ? hosts : ["127.0.0.1"]).flatMap((host) => {
      if (host === "0.0.0.0" || host === "::") return ["127.0.0.1"];
      return [host.includes(":") ? `[${host}]` : host];
    }),
  );

  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list ?? []) {
      if (net.internal || net.family !== "IPv4") continue;
      names.add(net.address);
    }
  }

  return [...names].map((host) => `http://${host}:${port}`);
}

const isServe = process.argv.includes("--serve");

function packZip() {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["./pack-zip.js"], (err, stdout) => {
      if (err) return reject(err);
      console.log(stdout.trim());
      resolve();
    });
  });
}

const zipPlugin = {
  name: "zip-plugin",
  setup(build) {
    build.onEnd(async (result) => {
      if (isServe && !result.errors.length) await packZip();
    });
  },
};

const portableNodeGuard = {
  name: "portable-node-guard",
  setup(build) {
    // pi-ai's browser-safe provider env helper retains a Bun-only node:fs
    // fallback behind a runtime guard. Replace that unreachable fallback so
    // the shipped WebView bundle has no external Node dependency at all.
    build.onResolve({ filter: /^node:fs$/ }, () => ({
      path: "node:fs",
      namespace: "portable-node-stub",
    }));
    build.onLoad({ filter: /.*/, namespace: "portable-node-stub" }, () => ({
      contents:
        'export function readFileSync() { throw new Error("Node filesystem is unavailable in the portable agent runtime"); }',
      loader: "js",
    }));
    build.onResolve({ filter: /^node:/ }, (args) => ({
      errors: [{ text: `Node runtime dependency is forbidden: ${args.path}` }],
    }));
  },
};

const minifiedCssText = {
  name: "minified-css-text",
  setup(build) {
    build.onLoad({ filter: /\.css$/ }, async ({ path }) => {
      const source = await fs.readFile(path, "utf8");
      const { code } = await esbuild.transform(source, { loader: "css", minify: true });
      return { contents: `export default ${JSON.stringify(code)}`, loader: "js" };
    });
  },
};

// Codemode's QuickJS engine ships next to main.js and loads on the first script run.
const quickJsWasm = {
  name: "quickjs-wasm",
  setup(build) {
    build.onEnd(async (result) => {
      if (result.errors.length) return;
      await fs.mkdir("dist", { recursive: true });
      await fs.copyFile("node_modules/quickjs-wasi/quickjs.wasm", "dist/quickjs.wasm");
    });
  },
};

const buildConfig = {
  entryPoints: {
    main: "src/main.ts",
    "diff-view": "src/ui/diffViewRuntime.ts",
    "mermaid-view": "src/ui/mermaidViewRuntime.ts",
    "codemode-worker": "src/codemode/worker.ts",
  },
  bundle: true,
  minify: true,
  // WebView loads this as UTF-8; avoid expanding Unicode provider data into escapes.
  charset: "utf8",
  platform: "browser",
  target: ["chrome90"],
  format: "iife",
  jsx: "automatic",
  jsxImportSource: "preact",
  define: {
    ELO_PUBLISHER_ID: JSON.stringify(process.env.ELO_PUBLISHER_ID ?? ""),
    ELO_AD_UNIT_ID: JSON.stringify(process.env.ELO_AD_UNIT_ID ?? ""),
    ELO_IOS_AD_UNIT_ID: JSON.stringify(process.env.ELO_IOS_AD_UNIT_ID ?? ""),
  },
  logLevel: "info",
  color: true,
  metafile: true,
  outdir: "dist",
  loader: {
    ".css": "text",
    ".svg": "text",
  },
  plugins: [portableNodeGuard, minifiedCssText, quickJsWasm, zipPlugin],
};

(async function () {
  if (isServe) {
    console.log("Starting development server...");

    const ctx = await esbuild.context(buildConfig);
    await ctx.watch();
    const { hosts, port } = await ctx.serve({
      servedir: ".",
      port: 3000,
    });
    for (const url of serveUrls(hosts, port)) {
      console.log(`Development server: ${url}`);
    }
  } else {
    console.log("Building for production...");
    const result = await esbuild.build(buildConfig);
    const output = result.metafile.outputs["dist/main.js"];
    const externalImports = Object.values(result.metafile.outputs).flatMap((entry) =>
      entry.imports.filter((item) => item.external),
    );
    if (externalImports.length) {
      throw new Error(
        `Portable bundle has external runtime imports: ${externalImports.map((entry) => entry.path).join(", ")}`,
      );
    }
    // Keep the agent and provider SDKs within the mobile bundle budget.
    if ((output?.bytes ?? 0) > 2_950_000) {
      throw new Error(`AI bundle exceeds the 2.95 MB mobile budget: ${output.bytes} bytes`);
    }
    await packZip();
    console.log("Production build complete.");
  }
})();
