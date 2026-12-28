import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { createServer } from "vite";

assert.equal(process.env.CP_TEST_MODEL_CACHE, "1");
const config = JSON.parse(process.env.CP_MODEL_CACHE_FIXTURE);
const {
  backend,
  project,
  alternate,
  alternateId,
  race,
  raceFirst,
  raceAssets,
  applyPath,
  peer,
  first,
  duplicates,
  points,
  assetPaths,
} = config;
assert.equal(new URL(backend).hostname, "127.0.0.1");
const auth = (token) => ({ authorization: `Bearer ${token}` });
let credentials = auth(process.env.CP_MODEL_CACHE_EDITOR);
const scenePath = (id) => `/api/v1/projects/${id}/scene-objects`;
const root = new URL("../", import.meta.url);
const tsconfig = JSON.parse(
  await readFile(new URL("tsconfig.json", root), "utf8"),
);
const expiredLease = Promise.withResolvers();
const leaseRequests = [];
const server = await createServer({
  configFile: false,
  root: fileURLToPath(root),
  css: { postcss: { plugins: [tailwind()] } },
  plugins: [
    {
      name: "held-model-lease-fixture",
      configureServer(server) {
        server.middlewares.use("/lease-retry", async (req, res, next) => {
          const url = new URL(req.url, backend);
          const lease = url.searchParams.get("fixture_lease");
          if (
            req.method !== "GET" ||
            !assetPaths.slice(0, 2).includes(url.pathname) ||
            (lease !== "A" && lease !== "B")
          )
            return next();
          const request = { path: url.pathname, lease, status: null };
          leaseRequests.push(request);
          try {
            if (lease === "A") {
              await expiredLease.promise;
              res.statusCode = request.status = 403;
              res.end("Fixture: expired download lease");
            } else {
              const upstream = await fetch(`${backend}${url.pathname}`);
              const bytes = Buffer.from(await upstream.arrayBuffer());
              res.statusCode = request.status = upstream.status;
              res.setHeader(
                "Content-Type",
                upstream.headers.get("content-type"),
              );
              res.setHeader("Content-Length", bytes.length);
              res.end(bytes);
            }
          } catch (error) {
            next(error);
          }
        });
      },
    },
  ],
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
});
await server.listen();
const { port } = server.httpServer.address();
const origin = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({
  executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
  args: [
    "--enable-unsafe-swiftshader",
    "--use-angle=swiftshader",
    "--renderer-process-limit=2",
  ],
});
const captures = process.env.CP_MODEL_CACHE_CAPTURE;
const initial = Promise.withResolvers();
let held = initial;
let activeProject = project;
let lease = 1;
let deny = false;
const gets = [];
const writes = [];
const errors = [];
const imageNames = [];
const leasesAdvertised = [];
const counts = () =>
  assetPaths.map((path) => gets.filter((get) => get.path === path).length);
const ordered = (ids, models) =>
  ids.map((id) => models.find((m) => m.id === id));
let page;
try {
  const context = await browser.newContext({
    viewport: { width: 1100, height: 760 },
    deviceScaleFactor: 1,
  });
  page = await context.newPage();
  page.setDefaultTimeout(25000);
  page.on("pageerror", (error) => {
    errors.push(error.message);
    console.error(error.message);
  });
  page.on("console", (message) => {
    if (message.type() === "error") console.error(message.text());
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  await context.route(`${origin}/api/v1/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (assetPaths.includes(url.pathname)) {
      assert.equal(request.method(), "GET");
      gets.push({
        project: activeProject,
        path: url.pathname,
        lease: url.searchParams.get("cache_fixture_lease"),
      });
      const wait = held;
      const done = wait && Promise.withResolvers();
      if (done) (wait.done ??= []).push(done.promise);
      if (wait) await wait.promise;
      // Chromium can have aborted the request after a scope switch.
      try {
        return await route.fulfill({
          response: await route.fetch({
            url: `${backend}${url.pathname}`,
            headers: { connection: "close" },
            maxRetries: 0,
          }),
        });
      } catch (error) {
        if (!wait) throw error;
        return;
      } finally {
        done?.resolve();
      }
    }
    if (request.method() !== "GET") {
      writes.push([request.method(), url.pathname]);
      assert.equal(request.method(), "POST");
      assert.equal(url.pathname, applyPath);
    }
    if (deny && url.pathname === scenePath(alternate)) {
      return route.fulfill({
        status: 403,
        json: { detail: "Fixture: project read revoked" },
      });
    }
    const response = await route.fetch({
      url: `${backend}${url.pathname}${url.search}`,
      headers: { ...request.headers(), ...credentials, connection: "close" },
      maxRetries: 0,
    });
    if (response.ok() && url.pathname === scenePath(race)) {
      const placements = await response.json();
      for (const placement of placements) {
        const binary = new URL(placement.download_url, backend);
        assert.ok(assetPaths.slice(0, 2).includes(binary.pathname));
        const label = raceFirst.includes(placement.id) ? "A" : "B";
        placement.download_url = `${origin}/lease-retry${binary.pathname}?fixture_lease=${label}`;
      }
      return route.fulfill({ response, json: placements });
    }
    if (
      response.ok() &&
      (url.pathname === scenePath(project) ||
        url.pathname === scenePath(alternate) ||
        url.pathname.startsWith("/api/v1/library/")) &&
      response.headers()["content-type"]?.includes("application/json")
    ) {
      const rewrite = (value) => {
        if (value === null || typeof value !== "object") return;
        if (value.download_url) {
          const binary = new URL(value.download_url, backend);
          if (assetPaths.includes(binary.pathname)) {
            binary.searchParams.set("cache_fixture_lease", lease);
            value.download_url = `${origin}${binary.pathname}${binary.search}`;
            leasesAdvertised.push({ lease, path: binary.pathname });
          }
        }
        for (const val of Object.values(value)) rewrite(val);
      };
      const json = await response.json();
      rewrite(json);
      return route.fulfill({ response, json });
    }
    return route.fulfill({ response });
  });
  const url = `${origin}/scripts/scene-review-fixture/http.html?${new URLSearchParams({ project, model: "unused", renderer: "webgl", modelCache: "1" })}`;
  await page.goto(url, { waitUntil: "commit", timeout: 90000 });
  await page.bringToFront();
  await page.waitForFunction(
    () =>
      window.readReviewFrame?.()?.backend === "webgl" &&
      window.frameCacheFixture?.(),
    null,
    { timeout: 65000 },
  );
  await page.waitForFunction(
    (ids) => ids.every((id) => window.readReviewFrame().ids.includes(id)),
    [...first, ...duplicates],
  );
  const draw = (ids, absent = [], replacedOwner) =>
    page.waitForFunction(
      ({ ids, absent, replacedOwner }) => {
        const frame = window.reviewFrames?.at(-1);
        const ready = (id) =>
          frame?.visibleModels.some(
            (p) =>
              p.id === id &&
              (p.meshCount || p.gaussianOwner) &&
              p.owner !== replacedOwner,
          );
        return frame && ids.every(ready) && absent.every((id) => !ready(id));
      },
      { ids, absent, replacedOwner },
    );
  const frame = () => page.evaluate(() => window.reviewFrames.at(-1));
  const loader = () => page.evaluate(() => window.readLoaderCounts());
  const button = (name) => page.getByRole("button", { name, exact: true });
  const main = button("Open comment: Primary cache models");
  const secondary = button("Open comment: Duplicate placements");
  const before = button("Before");
  const after = button("After");
  const close = button("Close comment");
  const open = async (target) => {
    if (await close.isVisible()) await close.click();
    await target.click();
  };
  const snap = async (label, checks) => {
    const coords = await page.evaluate(
      (points) => window.projectCacheProbe(points),
      points,
    );
    const sample = (data) =>
      page.evaluate(
        async ({ png, coords, checks }) => {
          const image = new Image();
          image.src = `data:image/png;base64,${png}`;
          await image.decode();
          const canvas = new OffscreenCanvas(image.width, image.height);
          const ctx = canvas.getContext("2d");
          ctx.drawImage(image, 0, 0);
          return checks.map(([index, channel, expected]) => {
            const [x, y] = coords[index];
            const { data } = ctx.getImageData(x - 15, y - 15, 31, 31);
            let count = 0;
            for (let i = 0; i < data.length; i += 4) {
              const values = data.slice(i, i + 3);
              if (
                values[channel] > 45 &&
                values.every(
                  (v, j) => channel === j || values[channel] > 1.65 * v,
                )
              )
                count++;
            }
            return { index, channel, expected, count };
          });
        },
        { png: data.toString("base64"), coords, checks },
      );
    let data, pixels;
    const deadline = Date.now() + 10000;
    do {
      data = await page.locator("canvas").screenshot();
      pixels = await sample(data);
      // Spark initializes a placed instance before its first sorted draw.
      if (pixels.every(({ count, expected }) => count >= 12 === expected))
        break;
    } while (Date.now() < deadline);
    console.log(
      JSON.stringify({
        label,
        transferCounts: counts(),
        loaderCounts: await loader(),
        placedInstances: (await frame()).visibleModels.filter(
          (placement) => placement.meshCount || placement.gaussianOwner,
        ),
        pixels,
      }),
    );
    if (captures) await writeFile(`${captures}/${label}-canvas.png`, data);
    for (const { count, expected } of pixels)
      assert.equal(count >= 12, expected, JSON.stringify(pixels));
    if (captures) {
      await page.screenshot({ path: `${captures}/${label}.png` });
      imageNames.push(`${label}-canvas.png`, `${label}.png`);
    }
  };

  await open(secondary);
  await before.click();
  await draw([], [...first, ...duplicates]);
  await expectPoll(() => counts().slice(0, 2).every(Boolean));
  const concurrent = counts();
  held = undefined;
  initial.resolve();
  await draw(first, duplicates);
  const firstOwners = ordered(first, (await frame()).visibleModels);
  await after.click();
  await draw([...first, ...duplicates]);
  const outputs = ordered(
    [...first, ...duplicates],
    (await frame()).visibleModels,
  );
  assert.deepEqual(
    outputs.map((model) => model.position.map((x) => Number(x.toFixed(5)))),
    points,
  );
  assert.notEqual(outputs[0].owner, outputs[2].owner);
  assert.notEqual(outputs[1].gaussianOwner, outputs[3].gaussianOwner);
  await snap("after-both-placements", [
    [0, 0, true],
    [1, 1, true],
    [2, 0, true],
    [3, 1, true],
  ]);
  assert.deepEqual(
    concurrent,
    [1, 1, 0],
    "one transfer for concurrent placements",
  );
  assert.deepEqual(await loader(), { glb: 2, splat: 2 });
  await before.click();
  await draw(first, duplicates);
  assert.deepEqual(
    ordered(first, (await frame()).visibleModels).map(
      (m) => m.gaussianOwner ?? m.owner,
    ),
    firstOwners.map((m) => m.gaussianOwner ?? m.owner),
  );
  await open(main);
  await before.click();
  await draw(duplicates, first);
  await snap("before-primary", [
    [0, 0, false],
    [1, 1, false],
    [2, 0, true],
    [3, 1, true],
  ]);
  lease++;
  await page.evaluate(() => window.refreshReviewCanonical());
  await page.evaluate(() => window.refreshReviewPins());
  const renewed = () =>
    assetPaths
      .slice(0, 2)
      .every((path) =>
        leasesAdvertised.some(
          (item) => item.lease === lease && item.path === path,
        ),
      );
  await expectPoll(renewed);
  await after.click();
  await draw([...first, ...duplicates]);
  const remounted = ordered(first, (await frame()).visibleModels);
  assert.notEqual(remounted[0].owner, firstOwners[0].owner);
  assert.notEqual(remounted[1].gaussianOwner, firstOwners[1].gaussianOwner);
  assert.deepEqual(
    counts(),
    [1, 1, 0],
    "fresh placements reuse retained source bytes",
  );
  await before.click();
  await draw(duplicates, first);
  await button("Apply changes").click();
  await draw([...first, ...duplicates]);
  await page.waitForFunction(() => !window.readReviewFrame().held);
  await snap("applied-canonical", [
    [0, 0, true],
    [1, 1, true],
  ]);
  assert.deepEqual(writes, [["POST", applyPath]]);
  assert.deepEqual(
    counts(),
    [1, 1, 0],
    "remount, renewal, thread switch and canonical Apply must not refetch the binaries",
  );

  const oldCanonical = (await frame()).visibleModels.find(
    (p) => p.id === first[0],
  ).owner;
  const edit = await fetch(`${backend}${peer}`, {
    method: "PUT",
    headers: { ...credentials, "content-type": "application/json" },
    body: JSON.stringify({
      revision: config.peerRevision,
      operations: [
        {
          op: "update_model",
          object_id: first[0],
          changes: { asset: config.replacement },
        },
      ],
    }),
  });
  assert.equal(edit.status, 200, await edit.text());
  await page.evaluate(() => window.refreshReviewPins());
  await expectPoll(() => counts()[2] === 1);
  await draw(first, duplicates, oldCanonical);
  await snap("new-file", [
    [0, 0, false],
    [0, 2, true],
    [1, 1, true],
  ]);
  assert.deepEqual(counts(), [1, 1, 1]);

  activeProject = alternate;
  held = Promise.withResolvers();
  await page.evaluate((id) => window.switchReviewProject(id), alternate);
  await expectPoll(() => counts()[0] === 2);
  const beforeDenial = await loader();
  deny = true;
  await page.evaluate(() => window.refreshModelCacheScene());
  const cancelled = held;
  held = undefined;
  cancelled.resolve();
  await Promise.all(cancelled.done);
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  await draw([], [alternateId]);
  assert.deepEqual(
    await loader(),
    beforeDenial,
    "retired transfer must not start decoding after denial",
  );
  deny = false;
  await page.evaluate(() => window.refreshModelCacheScene());
  await draw([alternateId]);
  assert.deepEqual(counts(), [3, 1, 1]);
  const priorSession = (await frame()).visibleModels.find(
    (p) => p.id === alternateId,
  ).owner;
  credentials = auth(process.env.CP_MODEL_CACHE_SECOND_EDITOR);
  await page.evaluate(() => window.refreshReviewSession());
  await expectPoll(() => counts()[0] === 4);
  await draw([alternateId], [], priorSession);

  activeProject = race;
  await page.evaluate((id) => window.switchReviewProject(id), race);
  await page.waitForFunction(
    (id) =>
      window.readReviewFrame?.()?.project === id &&
      window.frameCacheFixture?.(),
    race,
  );
  await expectPoll(() => leaseRequests.length >= 2);
  const expectedLeases = (lease, status) =>
    assetPaths.slice(0, 2).map((path) => ({ path, lease, status }));
  const sortedLeases = (requests) =>
    [...requests].sort(
      (a, b) => a.path.localeCompare(b.path) || a.lease.localeCompare(b.lease),
    );
  assert.deepEqual(
    sortedLeases(leaseRequests),
    sortedLeases(expectedLeases("A", null)),
  );
  const loadersBeforeRace = await loader();
  const raceJoiners = [];
  for (const [index, asset] of raceAssets.entries()) {
    const current = await fetch(`${backend}/api/v1/projects/${race}`, {
      headers: credentials,
    });
    assert.equal(current.status, 200);
    const etag = current.headers.get("etag");
    assert.ok(etag);
    const created = await fetch(`${backend}${scenePath(race)}`, {
      method: "POST",
      headers: {
        ...credentials,
        "Content-Type": "application/json",
        "If-Match": etag,
      },
      body: JSON.stringify({
        library_asset_id: asset,
        position: points[index + 2],
      }),
    });
    assert.equal(created.status, 201);
    raceJoiners.push((await created.json()).id);
  }
  await page.evaluate(() => window.refreshModelCacheScene());
  await page.waitForFunction(
    (paths) =>
      paths.every((path) =>
        window
          .readFixtureLeaseAcquisitions()
          .some((entry) => entry.path === path && entry.lease === "B"),
      ),
    assetPaths.slice(0, 2),
  );
  const overlap = await page.evaluate(() =>
    window.readFixtureLeaseAcquisitions(),
  );
  const beforeRelease = structuredClone(leaseRequests);
  assert.deepEqual(
    sortedLeases(beforeRelease),
    sortedLeases(expectedLeases("A", null)),
    "B joined before A resolved, without starting a second GET",
  );
  assert.deepEqual(await loader(), loadersBeforeRace);
  expiredLease.resolve();
  const until = Date.now() + 10_000;
  while (
    leaseRequests.filter(
      (request) => request.lease === "B" && request.status !== null,
    ).length < 2 &&
    Date.now() < until
  )
    await new Promise((resolve) => setTimeout(resolve, 50));
  const leaseReceipt = {
    overlap,
    beforeRelease,
    requests: leaseRequests,
    loadersBeforeRace,
    loadersAfterRelease: await loader(),
  };
  console.log(JSON.stringify({ label: "held-lease-retry", ...leaseReceipt }));
  if (captures)
    await writeFile(
      `${captures}/lease-http-receipt.json`,
      JSON.stringify(leaseReceipt, null, 2),
    );
  const recoveredTransfers = sortedLeases([
    ...expectedLeases("A", 403),
    ...expectedLeases("B", 200),
  ]);
  assert.deepEqual(
    sortedLeases(leaseRequests),
    recoveredTransfers,
    "one real expired A GET and one real renewed B GET per file",
  );
  const raceIds = [...raceFirst, ...raceJoiners];
  await draw(raceIds);
  const raceModels = ordered(raceIds, (await frame()).visibleModels);
  assert.deepEqual(
    raceModels.map((p) => p.position.map((x) => Number(x.toFixed(5)))),
    points,
  );
  assert.equal(new Set(raceModels.map((p) => p.owner)).size, 4);
  assert.notEqual(raceModels[1].gaussianOwner, raceModels[3].gaussianOwner);
  assert.deepEqual(await loader(), {
    glb: loadersBeforeRace.glb + 2,
    splat: loadersBeforeRace.splat + 2,
  });
  await snap("renewed-lease-placements", [
    [0, 0, true],
    [1, 1, true],
    [2, 0, true],
    [3, 1, true],
  ]);
  assert.deepEqual(sortedLeases(leaseRequests), recoveredTransfers);

  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      final: true,
      gets,
      loaderCounts: await loader(),
      writes,
      nativePngs: imageNames,
      cacheDisabled: true,
      deviceScaleFactor: 1,
      viewport: [1100, 760],
    }),
  );
  if (captures)
    await writeFile(
      `${captures}/browser-receipt.json`,
      JSON.stringify(
        {
          gets,
          writes,
          loaderCounts: await loader(),
          imageNames,
          viewport: [1100, 760],
          cacheDisabled: true,
        },
        null,
        2,
      ),
    );
} catch (error) {
  if (page && !page.isClosed()) {
    console.error(
      "Fixture state at failure:",
      await page
        .evaluate(() => ({
          ready: document.readyState,
          canvases: document.querySelectorAll("canvas").length,
          frame: window.readReviewFrame?.(),
          cameraProbe: typeof window.frameCacheFixture,
          counts: window.readLoaderCounts?.(),
        }))
        .catch(() => undefined),
    );
  }
  throw error;
} finally {
  expiredLease.resolve();
  initial.resolve();
  held?.resolve();
  await browser.close();
  await server.close();
}

async function expectPoll(check) {
  const timeout = Date.now() + 20000;
  while (!check() && Date.now() < timeout)
    await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(check(), JSON.stringify(gets));
}
