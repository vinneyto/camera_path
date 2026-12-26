import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { chromium } from "playwright";

const cfg = JSON.parse(process.env.CP_PUBLIC_COMMENT_CONFIG);
const root = `/api/v1/projects/${cfg.project}`;
const thread = `${root}/comment-pins/${cfg.pin}`;
const url = `${cfg.origin}/projects/${cfg.project}`;
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || undefined,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
const bytesHash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const evidence = [];
async function record(page, name) {
  const file = `${name}.png`;
  const bytes = await page.screenshot({
    path: join(cfg.output, file),
    animations: "disabled",
  });
  evidence.push({
    file,
    sha256: bytesHash(bytes),
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  });
}

// A full frame from the real viewer (not the canonical-only screenshot tool).
async function greenPixels(page, wanted, placements = 2) {
  const deadline = Date.now() + 18000;
  let pixels;
  do {
    const bytes = await page.screenshot();
    pixels = await page.evaluate(async (base64) => {
      const img = new Image();
      img.src = `data:image/png;base64,${base64}`;
      await img.decode();
      const probe = document.createElement("canvas");
      probe.width = img.naturalWidth;
      probe.height = img.naturalHeight;
      const ctx = probe.getContext("2d");
      ctx.drawImage(img, 0, 0);
      const p = ctx.getImageData(0, 0, probe.width, probe.height).data;
      const columns = new Uint32Array(probe.width);
      let green = 0;
      let blue = 0;
      for (let i = 0; i < p.length; i += 4) {
        if (
          p[i + 1] > 180 &&
          p[i] + 45 < p[i + 1] &&
          p[i + 2] + 80 < p[i + 1]
        ) {
          green++;
          columns[(i / 4) % probe.width]++;
        }
        if (
          p[i + 2] > 120 &&
          p[i + 2] < 180 &&
          p[i + 2] > p[i + 1] + 20 &&
          p[i + 2] > p[i] + 45
        )
          blue++;
      }
      const greenBands = [];
      let total = 0;
      for (const column of [...columns, 0]) {
        if (column) total += column;
        else if (total) {
          if (total > 100) greenBands.push(total);
          total = 0;
        }
      }
      return { green, blue, greenBands };
    }, bytes.toString("base64"));
    if (wanted ? pixels.greenBands.length >= placements : pixels.green < 10)
      return pixels;
    await new Promise((resolve) => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
  assert.fail(
    `Expected ${wanted ? `${placements} visible` : "no"} green placements; saw ${JSON.stringify(pixels)}`,
  );
}

async function verifyLayout(mobile, editor = false) {
  const layout = mobile ? "mobile" : "desktop";
  const context = await browser.newContext({
    viewport: mobile
      ? { width: 393, height: 852 }
      : { width: 1180, height: 800 },
    isMobile: mobile,
    hasTouch: mobile,
    acceptDownloads: true,
  });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  try {
    if (editor)
      await context.addCookies([
        {
          name: "camera-path-session",
          value: process.env.CP_PUBLIC_COMMENT_TOKEN,
          url: cfg.origin,
          httpOnly: true,
        },
      ]);
    page.setDefaultTimeout(20000);
    const reads = [];
    const writes = [];
    page.on("request", (req) => {
      const { pathname: path, search } = new URL(req.url());
      if (!path.startsWith("/api/v1/")) return;
      if (["GET", "HEAD", "OPTIONS"].includes(req.method()))
        reads.push(path + search);
      else writes.push([req.method(), path]);
    });
    const named = (role, name) => page.getByRole(role, { name, exact: true });
    const press = (control) => (mobile ? control.tap() : control.click());
    const recovering = !mobile && !editor;
    const modelPin = named(
      "button",
      "Open comment: Review the green sculpture",
    );
    const conflictLabel = page.getByText("Conflict:", { exact: true });
    const assetReads = (url) => reads.filter((path) => path === url).length;
    const firstFailure = recovering
      ? page.waitForResponse(
          (r) =>
            new URL(r.url()).pathname === cfg.modelUrl && r.status() === 503,
        )
      : null;
    const siblingReady = recovering
      ? page.waitForResponse(
          (r) =>
            new URL(r.url()).pathname === cfg.siblingUrl && r.status() === 200,
        )
      : null;
    const modelHashes = [];
    if (!editor)
      await page.route(`${cfg.origin}${cfg.modelUrl}`, async (route) => {
        if (recovering && assetReads(cfg.modelUrl) === 1) {
          await route.fulfill({
            status: 503,
            headers: { "Cache-Control": "no-store" },
          });
          return;
        }
        // Inspect the origin bytes and deliver that very response. Chromium's
        // DevTools may not retain a fetch response consumed as a Blob.
        const response = await route.fetch();
        modelHashes.push(bytesHash(await response.body()));
        await route.fulfill({ response });
      });
    const model = editor
      ? null
      : page.waitForResponse(
          (r) =>
            new URL(r.url()).pathname === cfg.modelUrl && r.status() === 200,
          { timeout: 60000 },
        );
    const openModelThread = () =>
      Promise.all([
        page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname ===
              `${thread}/${editor ? "thread" : "public-thread"}` &&
            response.status() === 200,
        ),
        press(modelPin),
      ]);
    await page.goto(url);
    if (editor) {
      await page.waitForFunction(
        () => window.editor?.getStatus().canEdit === true,
      );
    } else {
      if (!recovering) await model;
      assert.deepEqual(await context.cookies(), []);
      assert.equal(await page.getByLabel("Comment history").count(), 0);
      assert.equal(await named("button", "Before").count(), 0);
    }
    let retry;
    if (recovering) {
      await Promise.all([firstFailure, siblingReady]);
      await openModelThread();
      await conflictLabel.waitFor();
      assert.equal(await named("button", "After").isEnabled(), false);
      const failedPixels = await greenPixels(page, false);
      assert.equal(assetReads(cfg.modelUrl), 1);
      assert.equal(assetReads(cfg.siblingUrl), 1);
      await record(page, "desktop-transient-preview-conflict");
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await model;
      await conflictLabel.waitFor({ state: "hidden" });
      assert.equal(await named("button", "After").isEnabled(), true);
      retry = {
        failedPixels,
        recoveredPixels: await greenPixels(page, true),
        scopedGets: assetReads(cfg.modelUrl),
        healthySiblingGets: assetReads(cfg.siblingUrl),
      };
      assert.equal(retry.scopedGets, 2);
      assert.equal(retry.healthySiblingGets, 1);
    }
    const initialPixels = await greenPixels(page, true);
    if (!recovering) await openModelThread();
    const history = page.locator('[aria-label="Comment history"]');
    await history
      .getByText("The green sculpture is ready for review.", { exact: true })
      .waitFor();
    assert.deepEqual(
      await history
        .locator("ol > li")
        .evaluateAll((items) =>
          items
            .map((li) =>
              li
                .querySelector(".whitespace-pre-wrap")
                ?.textContent?.replace(/^Edit comment: /, ""),
            )
            .filter(Boolean),
        ),
      [
        "Review the green sculpture",
        "Editor: keep the stand as saved.",
        "The green sculpture is ready for review.",
      ],
    );
    await history.getByText("Agent", { exact: true }).waitFor();
    const before = named("button", "Before");
    const after = named("button", "After");
    await after.waitFor();
    const comparisonSpace = () =>
      named("dialog", "Comment pin").evaluate(
        (sheet) =>
          (window.visualViewport?.height ??
            document.documentElement.clientHeight) -
          Number.parseFloat(sheet.style.maxHeight),
      );
    if (mobile) assert.equal(await comparisonSpace(), 64);
    const editorComposer = named(
      "textbox",
      mobile ? "Comment text" : "Comment message",
    );
    const apply = named("button", "Apply changes");
    if (editor) {
      await editorComposer.waitFor();
      await apply.waitFor();
      assert.equal(await apply.isEnabled(), true);
    } else {
      assert.equal(await editorComposer.count(), 0);
      assert.equal(await apply.count(), 0);
      assert.equal(
        await page
          .getByRole("button", {
            name: /^(?:Send comment|Add attachment|Screenshot|Delete comment(?: pin)?)$/,
          })
          .count(),
        0,
      );
      assert.equal(
        await page.getByRole("button", { name: /^Edit comment:/ }).count(),
        0,
      );
      assert.equal(await page.locator('input[type="file"]').count(), 0);
      assert.equal(
        reads.filter((path) => path.startsWith("/api/v1/library/")).length,
        0,
      );
      await record(page, `${layout}-read-only-thread`);
    }
    await press(before);
    assert.equal(await before.getAttribute("aria-pressed"), "true");
    const beforePixels = await greenPixels(page, false);
    await press(after);
    assert.equal(await after.getAttribute("aria-pressed"), "true");
    const afterPixels = await greenPixels(page, true);

    const originalImage = editor
      ? ""
      : `${thread}/public-thread/messages/${cfg.pin}/annotation`;
    if (originalImage) assert.ok(!reads.includes(originalImage));
    await press(named("button", "Open scene annotation"));
    const annotation = named("dialog", "Scene annotation");
    await annotation.getByRole("img").waitFor();
    assert.equal(
      await annotation.getByRole("img").evaluate((img) => img.naturalWidth),
      784,
    );
    if (!editor) {
      assert.ok(reads.includes(originalImage));
      await record(page, `${layout}-annotation`);
    }
    await press(annotation.getByRole("button", { name: "Close image" }));
    await annotation.waitFor({ state: "hidden" });
    await press(named("button", "Open Silhouette.png full size"));
    const raster = named("dialog", "Silhouette.png preview");
    await raster.getByRole("img").waitFor();
    assert.equal(
      await raster.getByRole("img").evaluate((img) => img.naturalWidth),
      760,
    );
    if (!editor) await record(page, `${layout}-raster-lightbox`);
    await press(raster.getByRole("button", { name: "Close image" }));
    await raster.waitFor({ state: "hidden" });
    const pdf = page.waitForEvent("download");
    await press(named("link", "Download Workshop notes.pdf"));
    const savedPdf = await pdf;
    assert.equal(savedPdf.suggestedFilename(), "Workshop notes.pdf");
    assert.equal(bytesHash(await readFile(await savedPdf.path())), cfg.pdfHash);
    await press(named("button", mobile ? "Close" : "Close comment"));
    await press(named("button", "Open comment: Conflicting proposal"));
    await page
      .getByText(/Operation 2: The target model does not exist/)
      .waitFor();
    assert.equal(await before.isEnabled(), false);
    // Opening another thread reframes the editor and can cover a placement
    // behind the panel. The two-renderer assertion belongs to the main thread.
    const conflictPixels = await greenPixels(page, true, 1);
    assert.ok(
      conflictPixels.blue > 100,
      "the refused deletion must leave the saved blue stand visible",
    );
    if (!editor) {
      assert.equal(await apply.count(), 0);
      await record(page, `${layout}-conflict`);
    }
    await press(named("button", mobile ? "Close" : "Close comment"));
    await press(named("button", "Open comment: Notes on the stand"));
    await history.getByText(/Notes on the stand$/).waitFor();
    // The After scene still includes another thread's two placements. A
    // selected note without its own proposal must not reserve comparison UI.
    const noteOnlyPixels = await greenPixels(page, true, 1);
    assert.equal(await before.count(), 0);
    assert.equal(await after.count(), 0);
    assert.equal(await apply.count(), 0);
    if (mobile) assert.equal(await comparisonSpace(), 0);
    if (!editor) await record(page, `${layout}-no-proposal`);
    if (recovering) {
      assert.equal(assetReads(cfg.siblingUrl), 1);
      assert.equal(
        assetReads(cfg.modelUrl),
        2,
        "healthy remount reuses the acquired file",
      );
    }
    if (!editor) assert.deepEqual(modelHashes, [cfg.modelHash]);
    assert.deepEqual(writes, [], "the browser preview must not write");
    assert.deepEqual(pageErrors, []);
    return {
      layout,
      editor,
      initialPixels,
      beforePixels,
      afterPixels,
      conflictPixels,
      noteOnlyPixels,
      modelHashes,
      retry,
      writes,
    };
  } catch (error) {
    await page.screenshot({
      path: join(
        cfg.output,
        `debug-${layout}-${editor ? "editor" : "signed-out"}.png`,
      ),
    });
    console.error(
      JSON.stringify({ layout, editor, pageErrors, consoleErrors }),
    );
    throw error;
  } finally {
    await context.close();
  }
}

async function verifyInterruptedRetry() {
  const context = await browser.newContext({
    viewport: { width: 1180, height: 800 },
  });
  const page = await context.newPage();
  const discoveryUrl = `${root}/public-comment-scene-diffs`;
  const isAsset = (request, path) =>
    request.method() === "GET" && new URL(request.url()).pathname === path;
  const reads = [];
  const writes = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (!path.startsWith("/api/v1/")) return;
    if (request.method() === "GET") reads.push(path);
    else writes.push([request.method(), path]);
  });
  const requests = (path) => reads.filter((value) => value === path).length;
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const released = Promise.withResolvers();
  try {
    page.setDefaultTimeout(20000);
    await page.route(`${cfg.origin}${cfg.modelUrl}`, async (route) => {
      switch (requests(cfg.modelUrl)) {
        case 1:
          await route.fulfill({
            status: 503,
            headers: { "Cache-Control": "no-store" },
          });
          break;
        case 2: {
          // The disposable origin answers the exact retry, but Chromium must
          // still be waiting for its bytes when discovery retires the owner.
          const response = await route.fetch();
          held.resolve({
            status: response.status(),
            hash: bytesHash(await response.body()),
          });
          await release.promise;
          try {
            await route.fulfill({ response });
          } catch {
            // The page has already canceled the request.
          } finally {
            released.resolve();
          }
          break;
        }
        default:
          await route.continue();
      }
    });
    const siblingReady = page.waitForResponse(
      (response) =>
        isAsset(response.request(), cfg.siblingUrl) && response.ok(),
    );
    await page.goto(url);
    await siblingReady;
    await page
      .getByRole("button", {
        name: "Open comment: Review the green sculpture",
        exact: true,
      })
      .click();
    const conflict = page.getByText("Conflict:", { exact: true });
    const after = page.getByRole("button", { name: "After", exact: true });
    await conflict.waitFor();
    assert.equal(requests(cfg.modelUrl), 1);
    assert.equal(requests(cfg.siblingUrl), 1);
    const refresh = () =>
      page.evaluate(() => window.dispatchEvent(new Event("online")));
    await refresh();
    const retry = await Promise.race([
      held.promise,
      page
        .waitForTimeout(15_000)
        .then(() => assert.fail("Retry did not start")),
    ]);
    assert.deepEqual(retry, { status: 200, hash: cfg.modelHash });
    await conflict.waitFor({ state: "hidden" });
    assert.equal(await after.isEnabled(), true);
    const aborted = page.waitForEvent("requestfailed", {
      predicate: (request) => isAsset(request, cfg.modelUrl),
    });
    await page.route(
      `${cfg.origin}${discoveryUrl}`,
      (route) => route.fulfill({ status: 503 }),
      { times: 1 },
    );
    await refresh();
    const cancellation = (await aborted).failure()?.errorText;
    assert.equal(cancellation, "net::ERR_ABORTED");
    await after.waitFor({ state: "visible" });
    assert.equal(await after.isEnabled(), false);
    assert.equal(requests(cfg.modelUrl), 2);
    release.resolve();
    await released.promise;

    // Let the identical discovery complete, including the confirmation. The
    // sibling's remount proves the new composition reached the renderer.
    const siblingRemount = page.waitForResponse(
      (response) =>
        isAsset(response.request(), cfg.siblingUrl) && response.ok(),
    );
    await refresh();
    await siblingRemount;
    assert.equal(
      requests(cfg.modelUrl),
      2,
      "retired retry must not start a third scoped GET",
    );
    await conflict.waitFor();
    assert.equal(await after.isEnabled(), false);
    const pixels = await greenPixels(page, false);
    await record(page, "desktop-interrupted-preview-retry");
    assert.equal(requests(cfg.modelUrl), 2);
    assert.equal(requests(cfg.siblingUrl), 2);
    assert.deepEqual(writes, []);
    assert.deepEqual(pageErrors, []);
    return {
      retry,
      cancellation,
      scopedGets: requests(cfg.modelUrl),
      healthySiblingGets: requests(cfg.siblingUrl),
      pixels,
      writes,
    };
  } finally {
    release.resolve();
    await context.close();
  }
}

async function verifyPanorama(mode) {
  const { project, url, hash } = cfg.panorama;
  const api = `/api/v1/projects/${project}/public-comment-scene-diffs`;
  const context = await browser.newContext({
    viewport: { width: 1180, height: 800 },
  });
  const page = await context.newPage();
  const transfers = [];
  const writes = [];
  const errors = [];
  let discovers = 0;
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/v1/") && request.method() !== "GET")
      writes.push([request.method(), path]);
    if (path === url)
      transfers.push({
        method: request.method(),
        type: request.resourceType(),
      });
  });
  page.on("response", (response) => {
    if (new URL(response.url()).pathname === api && response.ok()) discovers++;
  });
  async function discovery(event, count = 2) {
    const target = discovers + count;
    await page.evaluate(
      (event) => window.dispatchEvent(new Event(event)),
      event,
    );
    const start = Date.now();
    while (discovers < target && Date.now() - start < 15000)
      await page.waitForTimeout(70);
    assert.ok(
      discovers >= target,
      `Expected ${target} public discoveries, got ${discovers}`,
    );
  }
  async function violet(wanted) {
    const deadline = Date.now() + 15000;
    let rgb;
    do {
      const image = await page.screenshot({
        clip: { x: 520, y: 180, width: 4, height: 4 },
      });
      rgb = await page.evaluate(async (data) => {
        const img = new Image();
        img.src = `data:image/png;base64,${data}`;
        await img.decode();
        const c = document.createElement("canvas").getContext("2d");
        c.drawImage(img, 0, 0);
        return Array.from(c.getImageData(2, 2, 1, 1).data).slice(0, 3);
      }, image.toString("base64"));
      const [r, g, b] = rgb;
      if ((r > g + 55 && b > g + 70) === wanted) return rgb;
      await page.waitForTimeout(100);
    } while (Date.now() < deadline);
    assert.fail(
      `Expected ${wanted ? "violet panorama" : "default background"}; observed ${rgb}`,
    );
  }
  try {
    page.setDefaultTimeout(20000);
    const sourceHashes = [];
    await page.route(`${cfg.origin}${url}`, async (route) => {
      if (mode === "recovering" && transfers.length === 1) {
        await route.fulfill({
          status: 503,
          headers: { "Cache-Control": "no-store" },
        });
        return;
      }
      const response = await route.fetch();
      const bytes = await response.body();
      sourceHashes.push(bytesHash(bytes));
      if (mode === "malformed") {
        // Same authorized PNG URL, valid header, truncated data: decoding fails.
        await route.fulfill({
          status: response.status(),
          contentType: "image/png",
          body: bytes.subarray(0, 40),
        });
      } else {
        await route.fulfill({ response });
      }
    });
    await page.goto(`${cfg.origin}/projects/${project}`);
    await page
      .getByRole("button", {
        name: "Open comment: Review the violet panorama",
        exact: true,
      })
      .click();
    const conflict = page.getByText("Conflict:", { exact: true });
    const before = page.getByRole("button", { name: "Before", exact: true });
    const after = page.getByRole("button", { name: "After", exact: true });
    let initial;
    if (mode !== "valid") {
      await conflict.waitFor();
      assert.equal(await after.isEnabled(), false);
      initial = await violet(false);
      assert.equal(transfers.length, 1);
      await discovery("online", 3);
    }
    let restored;
    if (mode === "malformed") {
      await discovery("focus");
      await discovery("online");
      assert.equal(await after.isEnabled(), false);
      await conflict.waitFor();
      await violet(false);
      await record(page, "desktop-panorama-conflict");
    } else {
      restored = await violet(true);
      await conflict.waitFor({ state: "hidden" });
      await before.click();
      await violet(false);
      await after.click();
      await violet(true);
      await discovery("focus");
      await discovery("online");
      if (mode === "valid") {
        await page.mouse.move(520, 180);
        await record(page, "desktop-public-panorama");
      }
    }
    assert.equal(transfers.length, mode === "valid" ? 1 : 2);
    assert.ok(
      transfers.every(
        ({ method, type }) => method === "GET" && type === "fetch",
      ),
    );
    assert.deepEqual(
      sourceHashes,
      Array(mode === "malformed" ? 2 : 1).fill(hash),
    );
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
    assert.deepEqual(await context.cookies(), []);
    return {
      mode,
      discovers,
      transfers,
      sourceHashes,
      initial,
      restored,
      writes,
    };
  } catch (error) {
    await page.screenshot({
      path: join(cfg.output, `debug-panorama-${mode}.png`),
    });
    console.error(JSON.stringify({ mode, discovers, transfers, errors }));
    throw error;
  } finally {
    await context.close();
  }
}

async function verifyStalledPanorama() {
  const { project, url, siblingUrl, hash } = cfg.stalledPanorama;
  const source = await fetch(`${cfg.origin}${url}`);
  assert.equal(source.status, 200);
  const bytes = Buffer.from(await source.arrayBuffer());
  assert.equal(bytesHash(bytes), hash);
  const prefix = bytes.subarray(0, 40);
  assert.ok(prefix.length < bytes.length);
  const streamClosed = Promise.withResolvers();
  let pngGets = 0;
  const proxy = createServer((incoming, outgoing) => {
    if (incoming.url === url && incoming.method === "GET") {
      outgoing.writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Type": "image/png",
        "Content-Length": bytes.length,
      });
      if (++pngGets === 1) {
        // Send real headers and a partial PNG over HTTP. Never release the
        // rest: the browser's fetch must cancel while consuming the body.
        const start = performance.now();
        outgoing.on("close", () =>
          streamClosed.resolve({
            elapsedMs: Math.round(performance.now() - start),
            complete: outgoing.writableFinished,
          }),
        );
        outgoing.write(prefix);
      } else outgoing.end(bytes);
      return;
    }
    const upstream = request(
      cfg.origin,
      {
        path: incoming.url,
        method: incoming.method,
        headers: { ...incoming.headers, host: new URL(cfg.origin).host },
      },
      (response) => {
        outgoing.writeHead(response.statusCode, response.headers);
        response.pipe(outgoing);
      },
    );
    outgoing.on("close", () => upstream.destroy());
    upstream.on("error", () => outgoing.destroy());
    incoming.pipe(upstream);
  });
  const listening = once(proxy, "listening");
  proxy.listen(0, "127.0.0.1");
  await listening;
  const context = await browser.newContext({
    viewport: { width: 1180, height: 800 },
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    const discoveries = `/api/v1/projects/${project}/public-comment-scene-diffs`;
    let discovers = 0;
    let siblingGets = 0;
    const writes = [];
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("response", (response) => {
      if (new URL(response.url()).pathname === discoveries && response.ok())
        discovers++;
    });
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path === siblingUrl) siblingGets++;
      if (path.startsWith("/api/v1/") && request.method() !== "GET")
        writes.push([request.method(), path]);
    });
    // Let Chrome really decode the entire second PNG, but hold completion
    // of that validation past abort. Close must still run when released.
    await page.addInitScript(
      ({ size, path }) => {
        const realDecode = window.createImageBitmap.bind(window);
        const held = Promise.withResolvers();
        const witness = {
          decoded: 0,
          closed: 0,
          expired: [],
          release: held.resolve,
        };
        window.stalledPanoramaDecode = witness;
        const realFetch = window.fetch.bind(window);
        window.fetch = (input, init) => {
          if (input === path && init?.signal) {
            const start = performance.now();
            init.signal.addEventListener(
              "abort",
              () =>
                witness.expired.push({
                  elapsedMs: Math.round(performance.now() - start),
                  reason: init.signal.reason.name,
                }),
              { once: true },
            );
          }
          return realFetch(input, init);
        };
        window.createImageBitmap = async (...args) => {
          const bitmap = await realDecode(...args);
          const [source] = args;
          if (
            source instanceof Blob &&
            source.type === "image/png" &&
            source.size === size
          ) {
            const close = bitmap.close.bind(bitmap);
            bitmap.close = () => {
              close();
              witness.closed++;
            };
            witness.decoded++;
            await held.promise;
          }
          return bitmap;
        };
      },
      { size: bytes.length, path: url },
    );
    const refresh = async (event) => {
      const target = discovers + 2;
      await page.evaluate(
        (event) => window.dispatchEvent(new Event(event)),
        event,
      );
      const end = Date.now() + 15000;
      while (discovers < target && Date.now() < end)
        await page.waitForTimeout(70);
      assert.ok(
        discovers >= target,
        `Expected ${target} public discoveries, got ${discovers}`,
      );
    };
    const [headers] = await Promise.all([
      page.waitForResponse(
        (response) => new URL(response.url()).pathname === url,
      ),
      page.goto(`http://127.0.0.1:${proxy.address().port}/projects/${project}`),
    ]);
    assert.equal(headers.status(), 200);
    assert.equal(headers.headers()["content-length"], String(bytes.length));
    assert.equal(headers.request().resourceType(), "fetch");
    // Sample the overlapping discovery while the first body is still held.
    // Opening the sheet and taking a GPU screenshot can consume that window.
    await refresh("focus");
    assert.equal(pngGets, 1);
    assert.equal(siblingGets, 0);
    await page
      .getByRole("button", {
        name: "Open comment: Review the stalled panorama",
        exact: true,
      })
      .click();
    const conflict = page.getByText("Conflict:", { exact: true });
    const after = page.getByRole("button", { name: "After", exact: true });
    const initialPixels = await greenPixels(page, false);
    await conflict.waitFor();
    const canceled = await streamClosed.promise;
    assert.equal(canceled.complete, false);
    assert.ok(
      canceled.elapsedMs >= 9000 && canceled.elapsedMs < 18000,
      JSON.stringify(canceled),
    );
    assert.equal(await after.isEnabled(), false);
    const siblingPixels = await greenPixels(page, true, 1);
    assert.equal(pngGets, 1);
    assert.equal(siblingGets, 1);
    await page.mouse.move(520, 180);
    await record(page, "desktop-stalled-panorama-sibling");

    await refresh("online");
    await page.waitForFunction(
      () => window.stalledPanoramaDecode.decoded === 1,
    );
    assert.equal(pngGets, 2);
    assert.equal(
      await page.evaluate(() => window.stalledPanoramaDecode.closed),
      0,
    );
    await refresh("focus");
    assert.equal(pngGets, 2);
    await refresh("online");
    await page.waitForFunction(
      () => window.stalledPanoramaDecode.expired.length === 2,
    );
    const expired = await page.evaluate(
      () => window.stalledPanoramaDecode.expired,
    );
    assert.ok(
      expired.every(
        ({ elapsedMs, reason }) =>
          elapsedMs >= 9900 && elapsedMs < 18000 && reason === "TimeoutError",
      ),
      JSON.stringify(expired),
    );
    assert.equal(
      await page.evaluate(() => window.stalledPanoramaDecode.closed),
      0,
    );
    await refresh("focus");
    await page.evaluate(() => window.stalledPanoramaDecode.release());
    await page.waitForFunction(() => window.stalledPanoramaDecode.closed === 1);
    await refresh("online");
    assert.equal(pngGets, 2);
    assert.equal(siblingGets, 1);
    assert.equal(await after.isEnabled(), false);
    await conflict.waitFor();
    const exhaustedPixels = await greenPixels(page, true, 1);
    assert.deepEqual(errors, []);
    assert.deepEqual(writes, []);
    assert.deepEqual(await context.cookies(), []);
    return {
      discovers,
      pngGets,
      siblingGets,
      hash,
      status: headers.status(),
      prefixBytes: prefix.length,
      expired,
      totalBytes: bytes.length,
      canceled,
      initialPixels,
      siblingPixels,
      exhaustedPixels,
      bitmapClosedAfterRelease: await page.evaluate(
        () => window.stalledPanoramaDecode.closed,
      ),
      writes,
    };
  } finally {
    await context.close();
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
  }
}

try {
  await mkdir(cfg.output, { recursive: true });
  const runs = [];
  for (const [mobile, editor] of [
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])
    runs.push(await verifyLayout(mobile, editor));
  const interrupted = await verifyInterruptedRetry();
  const panoramas = [];
  for (const mode of ["valid", "recovering", "malformed"])
    panoramas.push(await verifyPanorama(mode));
  const stalledPanorama = await verifyStalledPanorama();
  await writeFile(
    join(cfg.output, "browser-proof.json"),
    JSON.stringify(
      {
        buildId: cfg.buildId,
        revision: cfg.revision,
        captures: evidence,
        runs,
        interrupted,
        panoramas,
        stalledPanorama,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(
    JSON.stringify({
      runs,
      interrupted,
      panoramas,
      stalledPanorama,
      captures: evidence.length,
    }),
  );
} finally {
  await browser.close();
}
