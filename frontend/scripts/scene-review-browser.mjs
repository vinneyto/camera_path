import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";

if (process.env.CP_TEST_SCENE_REVIEW !== "1") {
  throw new Error("Opt in with CP_TEST_SCENE_REVIEW=1 (loopback fixture only)");
}
const root = new URL("../", import.meta.url);
const tsconfig = JSON.parse(
  await readFile(new URL("tsconfig.json", root), "utf8"),
);
const renderer = process.env.CP_REVIEW_RENDERER ?? "webgl";
const assetBytes = await readFile(new URL("public/anchor-target.png", root));
assert.ok(renderer === "webgl" || renderer === "webgpu");
const requests = [];
let asset = Promise.withResolvers();
let release = Promise.withResolvers();
const server = await createServer({
  configFile: false,
  root: fileURLToPath(root),
  resolve: {
    alias: [
      {
        find: /^next\/link$/,
        replacement: fileURLToPath(
          new URL("./scene-review-fixture/fixture-link.tsx", import.meta.url),
        ),
      },
      ...Object.entries(tsconfig.compilerOptions.paths)
        .sort(([a], [b]) => b.length - a.length)
        .map(([key, [path]]) => ({
          find: new RegExp(`^${key.replace(/\*/g, "(.*)")}$`),
          replacement: fileURLToPath(new URL(path.replace(/\*/g, "$1"), root)),
        })),
    ],
  },
  server: { host: "127.0.0.1", port: 0, watch: null },
  plugins: [
    {
      name: "private-review-assets",
      configureServer(vite) {
        vite.middlewares.use((request, response, next) => {
          if (request.url !== "/scripts/scene-review-fixture/held-asset")
            return next();
          asset.resolve();
          void release.promise.then(() => {
            response.setHeader("Content-Type", "image/png");
            response.setHeader("Cache-Control", "no-store");
            response.end(assetBytes);
          });
        });
      },
    },
  ],
});

let browser;
try {
  await server.listen();
  const { port } = server.httpServer.address();
  browser = await chromium.launch({
    executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
    args: [
      "--enable-unsafe-swiftshader",
      "--use-angle=swiftshader",
      "--enable-unsafe-webgpu",
      "--use-vulkan=swiftshader",
      "--enable-features=Vulkan",
    ],
  });
  const page = await browser.newPage({
    viewport: { width: 1100, height: 680 },
  });
  page.setDefaultTimeout(45000);
  const pageErrors = [];
  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
    console.error(error);
  });
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url()).pathname;
    if (request.method() !== "GET")
      requests.push({ method: request.method(), url });
    else if (
      url === "/api/v1/projects/scene-review-fixture/comment-pins/pin-a/thread"
    ) {
      await route.fulfill({
        json: {
          pin: {
            id: "pin-a",
            position: [0, 0, 0],
            text: "Saved fixture note",
            scene_object_id: "cube",
            status: "not_in_progress",
          },
          messages: [],
        },
        headers: { ETag: '"7"' },
      });
      return;
    }
    // Nothing goes to a real project or backend, even if a guard regresses.
    await route.fulfill({
      status: 404,
      json: { detail: "Fixture: no backend" },
    });
  });
  await page.goto(
    `http://127.0.0.1:${port}/scripts/scene-review-fixture/?${renderer}`,
    { waitUntil: "commit", timeout: 120000 },
  );
  const frame = () =>
    page.evaluate(() => window.sceneReviewFixture.readFrame());
  const review = () =>
    page.evaluate(() => window.sceneReviewFixture.readReview());
  const corner = (png) =>
    page.evaluate(async (base64) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const sample = document.createElement("canvas");
      sample.width = sample.height = 1;
      const context = sample.getContext("2d");
      context.drawImage(
        image,
        image.width - 8,
        image.height - 8,
        1,
        1,
        0,
        0,
        1,
        1,
      );
      return [...context.getImageData(0, 0, 1, 1).data];
    }, png.toString("base64"));
  await page.waitForFunction(
    () => window.sceneReviewFixture?.readFrame?.().shadowX === 0,
    null,
    { timeout: 120000 },
  );
  if (renderer === "webgl")
    await page.waitForFunction(() => window.sceneReviewFixture.readFrame().sky);
  const textarea = page.getByRole("textbox", { name: "Comment message" });
  const draft = "Leave this ordinary reply intact";
  await textarea.fill(draft);
  const queued = await page.evaluate(() =>
    window.sceneReviewFixture.sameTurn(),
  );
  assert.deepEqual(queued, [
    "SceneWriteRetiredError",
    "SceneWriteRetiredError",
  ]);
  await page.getByRole("button", { name: "Send comment" }).waitFor();
  await page.evaluate(() => window.sceneReviewFixture.openMenu());
  await page.getByRole("menuitem", { name: "Fixture edit" }).waitFor();
  const baseline = await frame();
  assert.equal(baseline.backend, renderer);
  assert.equal(baseline.sun, true);
  assert.equal(baseline.defaultLight, false);
  const canvas = await page.locator("canvas").elementHandle();
  const beforePixels = await canvas.screenshot();
  await page.evaluate(() => window.sceneReviewFixture.start());
  await asset.promise;
  await page.getByText("Preparing review…").waitFor();
  assert.equal(await page.getByRole("menu").count(), 0);
  assert.equal(
    await page.getByRole("button", { name: "Send comment" }).isDisabled(),
    true,
  );
  assert.equal(await textarea.inputValue(), draft);
  assert.equal((await frame()).cubeX, 0);
  assert.equal((await frame()).cube, baseline.cube);
  assert.deepEqual(requests, []);
  release.resolve();
  await page.waitForFunction(
    () =>
      window.sceneReviewFixture.readReview().rendered &&
      window.sceneReviewFixture.readFrame().shadowX === 1.5,
  );
  const after = await frame();
  assert.equal(after.sun, false);
  assert.equal(after.defaultLight, true, JSON.stringify(after));
  assert.equal(after.sky, false);
  assert.equal(after.cubeX, 1.5);
  assert.equal(after.canonicalX, 0);
  assert.equal(after.cube, baseline.cube);
  assert.ok(
    after.camera.every(
      (value, i) => Math.abs(value - baseline.camera[i]) < 1e-8,
    ),
  );
  assert.deepEqual(after.projection, baseline.projection);
  assert.deepEqual(after.orbitTarget, baseline.orbitTarget);
  assert.equal(
    await canvas.evaluate((el) => el === document.querySelector("canvas")),
    true,
  );
  const afterPixels = await canvas.screenshot();
  assert.notDeepEqual(beforePixels, afterPixels);
  const skyPixel = await corner(beforePixels);
  const fallbackPixel = await corner(afterPixels);
  assert.ok(
    skyPixel[2] > fallbackPixel[2] + 50,
    JSON.stringify({ skyPixel, fallbackPixel }),
  );
  assert.deepEqual(await review(), {
    active: true,
    after: true,
    rendered: true,
    ids: ["cube", "light", "sky"],
    etag: '"7"',
    x: 0,
  });
  await page.getByRole("button", { name: "Before", exact: true }).click();
  await page.waitForFunction(() => window.sceneReviewFixture.readFrame().sun);
  if (renderer === "webgl")
    await page.waitForFunction(() => window.sceneReviewFixture.readFrame().sky);
  assert.equal((await frame()).cubeX, 0);
  assert.equal(
    await page.getByRole("button", { name: "Send comment" }).isDisabled(),
    true,
  );
  await page.getByRole("button", { name: "After", exact: true }).click();
  await page.waitForFunction(
    () => window.sceneReviewFixture.readReview().rendered,
  );
  await page.getByRole("button", { name: "Close review" }).click();
  assert.equal(await textarea.inputValue(), draft);

  asset = Promise.withResolvers();
  release = Promise.withResolvers();
  await page.evaluate(() => window.sceneReviewFixture.start());
  await asset.promise;
  await textarea.press("Escape");
  await page.waitForFunction(() =>
    window.sceneReviewFixture.records.includes("aborted"),
  );
  release.resolve();
  assert.equal((await review()).active, false);
  assert.equal((await frame()).sun, true);
  assert.equal(await textarea.inputValue(), draft);
  if (renderer === "webgl") {
    asset = Promise.withResolvers();
    release = Promise.withResolvers();
    await page.evaluate(() => window.sceneReviewFixture.start());
    await asset.promise;
    assert.equal(
      await page.evaluate(() => window.sceneReviewFixture.loseWebGl()),
      true,
    );
    await page.waitForFunction(
      () =>
        window.sceneReviewFixture.records.filter(
          (result) => result === "aborted",
        ).length === 2,
    );
    release.resolve();
    assert.equal((await review()).active, false);
    assert.equal(await textarea.inputValue(), draft);
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(pageErrors, []);
  console.log(
    `${renderer}: held loopback GET + same-turn/queued fence, real canvas/lights/panorama/After frame, one canvas, canonical camera and data, cancel and preserved ordinary composer; 0 project writes`,
  );
} finally {
  release.resolve();
  await browser?.close();
  await server.close();
}
