// Private Spark/WebGL render harness using the actual Camera Path viewport.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const frontend = resolve(here, "../../frontend");
const requireFrontend = createRequire(join(frontend, "package.json"));
const { createServer } = await import(requireFrontend.resolve("vite"));
const { chromium } = requireFrontend("playwright");
const tailwind = requireFrontend("@tailwindcss/postcss");
const [, , snapshot, output, executablePath] = process.argv;
const { objects, view } = JSON.parse(await readFile(snapshot, "utf8"));
const arch = dirname(snapshot);
const viewport = { width: view.raster_width, height: view.raster_height };
const tsconfig = JSON.parse(await readFile(join(frontend, "tsconfig.json"), "utf8"));
const aliases = Object.entries(tsconfig.compilerOptions.paths)
  .sort(([a], [b]) => b.length - a.length)
  .map(([key, [path]]) => ({
    find: new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, (c) => c === "*" ? "(.*)" : `\\${c}`)}$`),
    replacement: resolve(frontend, path.replace(/\*/g, "$1")),
  }));
aliases.push({ find: /^next\/link$/, replacement: join(frontend, "scripts/scene-review-fixture/fixture-link.tsx") });
for (const name of ["react", "react-dom", "three", "@react-three/fiber", "@tanstack/react-query"]) {
  aliases.push({ find: name, replacement: join(frontend, "node_modules", name) });
}
const pagePath = "/__comment_agent_preview";
const assets = new Set(objects.flatMap((object) => object.download_url ? [object.download_url] : []));
const server = await createServer({
  configFile: false,
  root: frontend,
  esbuild: { jsx: "automatic" },
  css: { postcss: { plugins: [tailwind()] } },
  resolve: { alias: aliases },
  server: { host: "127.0.0.1", port: 0, watch: null, fs: { allow: [frontend, here] } },
  plugins: [{
    name: "comment-agent-preview",
    configureServer(vite) {
      vite.middlewares.use(async (req, res, next) => {
        if (req.method !== "GET") { res.statusCode = 405; res.end(); return; }
        if (req.url === pagePath) {
          const entry = `/@fs${join(here, "render-page.tsx")}`;
          res.setHeader("Content-Type", "text/html");
          res.end(`<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="${entry}"></script>`);
        } else if (req.url === `${pagePath}/data`) {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ objects, view }));
        } else if (assets.has(req.url) && /^\/__comment_asset\/asset-[0-9]+\.(glb|png)$/.test(req.url)) {
          const file = relative("/__comment_asset", req.url);
          res.setHeader("Content-Type", file.endsWith(".png") ? "image/png" : "model/gltf-binary");
          try { res.end(await readFile(join(arch, file))); }
          catch { res.statusCode = 404; res.end(); }
        } else if (req.url.startsWith("/api/")) {
          res.statusCode = 401; res.end();
        } else next();
      });
    },
  }],
});
let browser;
try {
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1, serviceWorkers: "block" });
  let forbidden = false;
  const errors = [];
  page.on("pageerror", (error) => errors.push(error));
  await page.route("**/*", (route) => {
    const request = route.request();
    if (new URL(request.url()).origin !== origin || request.method() !== "GET") {
      forbidden = true;
      return route.abort();
    }
    return route.continue();
  });
  await page.goto(origin + pagePath);
  await page.waitForFunction(() => window.commentPreviewFrames >= 3, null, { timeout: 45_000 });
  if (forbidden || errors.length) throw new Error("Browser preview was not isolated or had page errors");
  await page.locator("canvas").screenshot({ path: output, timeout: 8_000 });
  if (forbidden || errors.length) throw new Error("Browser preview was not isolated or had page errors");
} finally {
  try { await browser?.close(); } finally { await server.close(); }
}