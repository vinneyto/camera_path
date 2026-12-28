import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function verifyViewportAppearance({
  browser,
  origin,
  renderer,
  token,
  config,
}) {
  const { backend, appearanceCases, appearanceConflict, capture } = config;
  const evidence = [];
  const light = [235, 233, 229];
  const warm = [216, 200, 183];
  const close = (a, b, distance = 3) =>
    a.every((channel, i) => Math.abs(channel - b[i]) <= distance);

  async function review(item, { guest = false, captureOnly = false } = {}) {
    const dark = item.name === "background";
    const conflict = item.blockedTitle !== undefined;
    const fallback = conflict ? warm : dark ? [12, 16, 23] : light;
    const override = conflict ? [255, 0, 0] : dark ? [57, 48, 43] : warm;
    const page = await browser.newPage({
      viewport: { width: 900, height: 560 },
      deviceScaleFactor: 1,
    });
    const path = `/api/v1/projects/${item.project}`;
    const discovery = `${path}/${guest ? "public-comment-scene-diffs" : "comment-scene-diffs"}`;
    const applyPath = `${path}/comment-pins/${item.pin}/thread/scene-diff/apply`;
    const writes = [];
    const errors = [];
    const reads = [];
    const leaseReads = [];
    const downloads = [];
    let lease = "old";
    let writeAllowed = false;
    await page.addInitScript(
      (theme) => localStorage.setItem("camera-path-theme", theme),
      dark ? "dark" : "light",
    );
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort("blockedbyclient");
      if (
        !url.pathname.startsWith("/api/v1/") &&
        url.pathname !== item.panoramaPath &&
        url.pathname !== item.meshPath
      )
        return route.continue();
      if (request.method() !== "GET") {
        writes.push({
          path: url.pathname,
          method: request.method(),
          etag: request.headers()["if-match"],
          body: request.postDataJSON(),
        });
        if (
          !writeAllowed ||
          guest ||
          writes.length !== 1 ||
          url.pathname !== applyPath
        )
          return route.abort("blockedbyclient");
      }
      if (!guest && request.headers().authorization)
        throw new Error("Unexpected client credential");
      const asset = url.pathname === item.meshPath;
      const response = await route.fetch({
        url: `${backend}${url.pathname}${asset ? "" : url.search}`,
        headers: {
          ...request.headers(),
          ...(!guest && { Authorization: `Bearer ${token}` }),
        },
        maxRedirects: 0,
      });
      if (url.pathname === discovery && response.ok())
        reads.push(response.status());
      if (asset)
        downloads.push({
          lease: url.searchParams.get("lease"),
          status: response.status(),
        });
      if (
        conflict &&
        url.pathname === `${path}/scene-objects` &&
        response.ok()
      ) {
        const objects = await response.json();
        const mesh = objects.find(({ id }) => id === item.model);
        assert.equal(new URL(mesh.download_url).pathname, item.meshPath);
        leaseReads.push({
          lease,
          etag: response.headers().etag,
          file: mesh.library_asset_file_id,
        });
        mesh.download_url = `${item.meshPath}?lease=${lease}`;
        return route.fulfill({ response, json: objects });
      }
      if (
        item.panoramaPath &&
        url.pathname === `${path}/scene-objects` &&
        response.ok()
      ) {
        // Only rewrite the disposable local file lease to the fixture origin.
        // The authorized GET still returns the exact saved panorama bytes.
        const body = await response.text();
        return route.fulfill({
          response,
          body: body.replaceAll(
            `${backend}${item.panoramaPath}`,
            item.panoramaPath,
          ),
        });
      }
      return route.fulfill({ response });
    });
    page.setDefaultTimeout(45000);
    page.on("pageerror", (error) => errors.push(error.message));
    const query = new URLSearchParams({
      project: item.project,
      model: item.model,
      renderer,
      ...(conflict && {
        mesh: item.model,
        appearanceLease: item.meshPoint.join(","),
      }),
    });
    const url = `${origin}/scripts/scene-review-fixture/http.html?${query}`;
    const button = (name) => page.getByRole("button", { name, exact: true });
    const marker = button(`Open comment: ${item.title}`);
    const sceneCanvas = page
      .locator("[data-scene-input-surface] canvas:not([aria-hidden=true])")
      .first();
    const mask = page.locator(
      "[data-scene-input-surface] canvas[aria-hidden=true]",
    );
    async function frame() {
      await page.waitForFunction(
        ({ renderer, model }) => {
          const frame = window.readReviewFrame?.();
          return (
            frame?.backend === renderer &&
            frame.ids.includes(model) &&
            frame.viewMatrix &&
            (!window.location.search.includes("appearanceLease") ||
              frame.meshReady)
          );
        },
        { renderer, model: item.model },
        { timeout: 90000 },
      );
    }
    async function awaitAppearance(color, vignette) {
      await page.waitForFunction(
        ({ color, vignette }) => {
          const canvas = document.querySelector(
            "[data-scene-input-surface] canvas",
          );
          const mask = canvas?.nextElementSibling;
          return (
            canvas &&
            canvas.style.backgroundColor === color &&
            (mask instanceof HTMLCanvasElement &&
              mask.getAttribute("aria-hidden") === "true") === vignette
          );
        },
        { color, vignette },
      );
    }
    async function sample(label) {
      const box = await sceneCanvas.boundingBox();
      const png = await page.screenshot({ animations: "disabled" });
      const record = await page.evaluate(
        async ({ box, png }) => {
          const image = new Image();
          image.src = `data:image/png;base64,${png}`;
          await image.decode();
          const canvas = document.createElement("canvas");
          canvas.width = image.width;
          canvas.height = image.height;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(image, 0, 0);
          const pixel = (u, v) =>
            Array.from(
              ctx.getImageData(
                Math.round(box.x + u * box.width),
                Math.round(box.y + v * box.height),
                1,
                1,
              ).data,
            ).slice(0, 3);
          const mesh = window.readReviewFrame?.()?.meshNdc;
          return {
            width: image.width,
            height: image.height,
            canvas: box,
            edge: pixel(0.975, 0.48),
            corner: pixel(0.975, 0.16),
            falloff: pixel(0.88, 0.48),
            center: mesh
              ? pixel((mesh[0] + 1) / 2, (1 - mesh[1]) / 2)
              : pixel(0.5, 0.48),
          };
        },
        { box, png: png.toString("base64") },
      );
      const name = `${renderer}-${item.name}${guest ? "-guest" : ""}-${label}.png`;
      if (!conflict || !capture || captureOnly) {
        if (capture) await writeFile(join(capture, name), png);
        evidence.push({
          name,
          sha256: createHash("sha256").update(png).digest("hex"),
          ...record,
        });
      }
      return record;
    }
    async function assertControls() {
      const hit = await button("After").evaluate((control) => {
        const r = control.getBoundingClientRect();
        return control.contains(
          document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
        );
      });
      assert.equal(
        hit,
        true,
        "appearance must not cover the comparison controls",
      );
    }
    const rgb = (color) => `rgb(${color.join(", ")})`;
    try {
      await page.goto(url, { waitUntil: "domcontentloaded" });
      await frame();
      await marker.click();
      const before = button("Before");
      const after = button("After");
      const apply = button("Apply changes");
      const color = item.background ? rgb(override) : "";
      await after.waitFor();
      await page.waitForFunction(
        () => window.readReviewFrame?.()?.acknowledgedAfter,
      );
      await before.click();
      await awaitAppearance(conflict ? rgb(fallback) : "", false);
      await assertControls();
      const original = await sample("before");
      assert.equal(
        close(original.edge, fallback),
        !item.skybox,
        "canonical backdrop or saved skybox",
      );
      await after.click();
      await awaitAppearance(color, item.vignette);
      await assertControls();
      const shown = await sample("after");
      if (item.vignette) {
        assert.ok(
          shown.edge[0] < (item.background ? override[0] : fallback[0]) - 8,
        );
        assert.ok(shown.corner[0] <= shown.edge[0]);
        assert.ok(
          shown.falloff[0] > shown.edge[0] + 3,
          "sample the unsaturated falloff",
        );
        assert.ok(
          close(shown.center, original.center, 2),
          "lighting/control object center stays unchanged",
        );
        assert.equal(
          await mask.evaluate(
            (canvas) => getComputedStyle(canvas).pointerEvents,
          ),
          "none",
        );
      } else {
        assert.ok(close(shown.edge, item.skybox ? original.edge : override));
        if (conflict) {
          assert.ok(
            !close(original.center, fallback),
            "probe an actual GLB pixel",
          );
          assert.ok(
            !close(shown.center, override),
            "GLB pixel stays visible in After",
          );
        }
        assert.ok(
          close(shown.center, original.center, 2),
          `saved object shading stays unchanged (${original.center} vs ${shown.center})`,
        );
      }
      assert.ok(reads.length);
      const saved = await fetch(`${backend}${path}`);
      assert.equal(saved.headers.get("etag"), item.etag);
      assert.deepEqual((await saved.json()).viewport_appearance, item.saved);
      assert.deepEqual(writes, []);
      if (conflict) {
        assert.equal(await apply.isEnabled(), true);
        const canvas = await sceneCanvas.elementHandle();
        const current = await page.evaluate(() => window.readReviewFrame());
        assert.ok(current.comparisonStamp && current.meshReady);
        assert.equal(current.meshUrl, `${item.meshPath}?lease=old`);
        lease = "renewed";
        await page.evaluate(() => window.refreshReviewCanonical());
        await page.waitForFunction(
          (url) => window.readReviewFrame?.()?.meshUrl === url,
          `${item.meshPath}?lease=renewed`,
        );
        const renewed = await page.evaluate(() => window.readReviewFrame());
        assert.equal(renewed.comparisonStamp, current.comparisonStamp);
        assert.ok(renewed.meshReady);
        assert.deepEqual(renewed.meshOwnerIds, current.meshOwnerIds);
        assert.equal(await canvas.evaluate((node) => node.isConnected), true);
        assert.deepEqual(
          leaseReads.find((read) => read.lease === "renewed"),
          {
            lease: "renewed",
            etag: item.etag,
            file: item.file,
          },
        );
        assert.deepEqual(downloads, [{ lease: "old", status: 200 }]);

        // The current panel can cover its neighbor. Use the same native close
        // and reopen controls a reviewer would use rather than force a click.
        const closeThread = button("Close comment");
        await closeThread.click();
        await button(`Open comment: ${item.blockedTitle}`).click();
        await page
          .getByText(
            "Another proposal already changes this viewport appearance setting.",
          )
          .waitFor();
        assert.equal(await apply.isDisabled(), true);
        await awaitAppearance(color, false);
        const blocked = await sample("blocked");
        assert.ok(close(blocked.edge, override));
        assert.deepEqual(writes, []);
        if (captureOnly) return;
        await closeThread.click();
        await marker.click();
        await before.click();
        await awaitAppearance(rgb(fallback), false);
      }
      if (guest) {
        assert.equal(await apply.count(), 0);
        return;
      }
      if (item.name === "vignette") {
        await page.setViewportSize({ width: 740, height: 480 });
        await frame();
        const camera = await page.evaluate(
          () => window.readReviewFrame().camera,
        );
        const bounds = await sceneCanvas.boundingBox();
        await page.mouse.move(
          bounds.x + bounds.width * 0.71,
          bounds.y + bounds.height * 0.45,
        );
        await page.mouse.down();
        await page.mouse.move(
          bounds.x + bounds.width * 0.82,
          bounds.y + bounds.height * 0.48,
          { steps: 6 },
        );
        await page.mouse.up();
        await page.waitForFunction(
          (camera) =>
            JSON.stringify(window.readReviewFrame().camera) !==
            JSON.stringify(camera),
          camera,
        );
        const moved = await sample("resized-orbit");
        assert.notEqual(moved.canvas.width, shown.canvas.width);
        assert.ok(
          close(moved.edge, shown.edge, 3),
          "mask remains fixed to normalized viewport edges",
        );
        await page.setViewportSize({ width: 900, height: 560 });
      }
      writeAllowed = true;
      const acknowledged = page.waitForResponse(
        (response) => new URL(response.url()).pathname === applyPath,
      );
      await apply.click();
      const reply = await acknowledged;
      assert.equal(reply.status(), 200);
      const receipt = await reply.json();
      assert.equal(
        receipt.reviewed_scene_revision,
        Number(item.etag.slice(1, -1)),
      );
      assert.equal(
        receipt.applied_scene_revision,
        receipt.reviewed_scene_revision + 1,
      );
      assert.deepEqual(writes, [
        {
          path: applyPath,
          method: "POST",
          etag: item.etag,
          body: {
            revision: item.proposalRevision,
            proposal_id: item.proposalId,
          },
        },
      ]);
      writeAllowed = false;
      if (conflict) {
        await page
          .getByText("Scene proposal applied.", { exact: true })
          .waitFor();
        console.log(
          JSON.stringify({
            case: item.name,
            writes: writes.length,
            leaseReads,
            downloads,
            receipt,
          }),
        );
        return;
      }
      await page.reload({ waitUntil: "domcontentloaded" });
      await frame();
      await awaitAppearance(color, item.vignette);
      const refreshed = await sample("reloaded");
      assert.ok(
        close(refreshed.edge, shown.edge),
        "reloaded pixels match the reviewed edge",
      );
      assert.equal(writes.length, 1);
    } finally {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await page.close();
      if (errors.length) console.error({ pageErrors: errors });
      assert.deepEqual(errors, []);
    }
  }
  const cases = appearanceConflict ? [appearanceConflict] : appearanceCases;
  try {
    if (appearanceConflict) {
      if (capture) await review(appearanceConflict, { captureOnly: true });
    } else {
      await review(
        cases.find(({ name }) => name === "both"),
        { guest: true },
      );
    }
    for (const item of cases) await review(item);
  } finally {
    if (capture)
      await writeFile(
        join(capture, `${renderer}-pixels.json`),
        `${JSON.stringify(evidence, null, 2)}\n`,
      );
  }
  console.log(
    JSON.stringify({
      renderer,
      cases: cases.map(({ name }) => name),
      evidence,
    }),
  );
}
