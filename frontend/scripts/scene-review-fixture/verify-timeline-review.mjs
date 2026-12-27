import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function verifyTimelineReview({ browser, origin, token, config }) {
  const { project, backend, title, applyPath, etag, capture, lanes, guest } =
    config;
  const viewport = { width: 1100, height: 760 };
  const page = await browser.newPage({
    viewport,
    deviceScaleFactor: 1,
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(18000);
  const root = `/api/v1/projects/${project}`;
  const auth = { Authorization: `Bearer ${token}` };
  const writes = [];
  const reads = new Map();
  const errors = [];
  const frames = {};
  let allowApply = false;
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort("blockedbyclient");
    const { pathname: path } = url;
    if (!path.startsWith("/api/v1/")) return route.continue();
    if (path === `${root}/events`) return route.abort(); // No live event transport in this fixture.
    const method = request.method();
    if (method !== "GET") {
      writes.push({
        method,
        path,
        etag: request.headers()["if-match"],
        body: request.postDataJSON(),
      });
      if (
        !allowApply ||
        guest ||
        path !== applyPath ||
        method !== "POST" ||
        writes.length !== 1
      )
        return route.abort("blockedbyclient");
    }
    const response = await route.fetch({
      url: `${backend}${path}${url.search}`,
      headers: {
        ...request.headers(),
        connection: "close",
        ...(guest ? {} : auth),
      },
      maxRedirects: 0,
      maxRetries: 0,
    });
    if (method === "GET") reads.set(path, response.status());
    else writes.at(-1).status = response.status();
    return route.fulfill({ response });
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const pressed = (name) =>
    button(name).and(page.locator('[aria-pressed="true"]'));
  const apply = button("Apply changes");
  const savedAnchor = button(`Anchor: ${config.anchorLabel}`);
  const scrub = page.getByRole("slider", { name: "Playback position" });
  const stack = page.locator('[aria-label="Trajectory keyframe timelines"]');
  const frame = () => page.evaluate(() => window.readReviewFrame?.());
  const laneSelector = "[data-timeline-track]";
  const markerSelector = "[data-keyframe-id]";

  async function checkLanes(side) {
    const expected = lanes[side];
    await stack.waitFor();
    for (const [lane, ids] of Object.entries(expected)) {
      await stack.locator(`[data-timeline-track="${lane}"]`).waitFor();
      for (const id of ids)
        await stack.locator(`[data-keyframe-id="${id}"]`).waitFor();
    }
    const displayed = await stack
      .locator(laneSelector)
      .evaluateAll(
        (elements, selector) =>
          Object.fromEntries(
            elements.map((element) => [
              element.getAttribute("data-timeline-track"),
              [...element.querySelectorAll(selector)].map((marker) =>
                marker.getAttribute("data-keyframe-id"),
              ),
            ]),
          ),
        markerSelector,
      );
    assert.deepEqual(displayed, expected);
    await page.getByRole("button", { name: "Speed 1.50 m/s at 25%" }).waitFor();
  }
  async function captureFrame(label) {
    frames[label] = await frame();
    if (!capture) return;
    await mkdir(capture, { recursive: true });
    await page.screenshot({
      path: join(capture, `timelines-${label}.png`),
      animations: "disabled",
    });
  }
  async function frameOrbit() {
    await page.evaluate(async () => {
      await window.editor.ready();
      window.editor.setCamera({
        ...window.editor.getCamera(),
        position: [0, 7, 17],
        target: [0, 1, 0],
      });
      await window.editor.waitForFrame();
    });
  }
  async function selectRoute() {
    await page.waitForFunction((x) => {
      const f = window.readReviewFrame?.();
      return (
        f?.backend === "webgl" &&
        f.ids.includes("trajectory") &&
        Math.abs(f.x - x) < 1e-6
      );
    }, config.independentX);
    const hit = await page.evaluate(() => window.placementSample([1, 1, 0]));
    assert.equal(hit.onCanvas, true);
    await page.mouse.click(hit.x, hit.y);
  }
  async function verifyScrub(side) {
    await scrub.fill("0.75");
    const direction = side === "before" ? [-1, 0, 0] : [0, 0, -1];
    await page.waitForFunction((direction) => {
      const f = window.readReviewFrame?.();
      return (
        f?.cameraMode === "trajectory" &&
        Math.abs(f.playback.pathPosition - 0.75) < 1e-6 &&
        f.camera
          .slice(0, 3)
          .every((v, i) => Math.abs(v - [1.5, 1, 0][i]) < 0.03) &&
        f.forward.every((v, i) => Math.abs(v - direction[i]) < 0.02)
      );
    }, direction);
    if (side !== "reloaded") await captureFrame(`${side}-camera`);
    // The expanded track panel also scrubs the same active trajectory.
    await stack.press("ArrowLeft");
    await page.waitForFunction(() => {
      const f = window.readReviewFrame?.();
      return (
        Math.abs(f.playback.pathPosition - 0.74) < 1e-6 &&
        Math.abs(f.camera[0] - 1.44) < 0.03
      );
    });
  }
  try {
    await page.addInitScript(() =>
      localStorage.setItem("camera-path-theme", "dark"),
    );
    const params = new URLSearchParams({
      project,
      model: config.independent,
      trajectory: "1",
      timelines: "1",
    });
    await page.goto(
      `${origin}/scripts/scene-review-fixture/http.html?${params}`,
      { waitUntil: "commit" },
    );
    await page.waitForFunction(() => window.readReviewFrame, null, {
      timeout: 45000,
    });
    await frameOrbit();
    await button(`Open comment: ${title}`).click({ timeout: 45000 });
    await pressed("After").waitFor();
    await selectRoute();
    await page.getByText("Read-only comparison", { exact: true }).waitFor();
    await checkLanes("after");
    assert.equal(
      await savedAnchor.count(),
      0,
      "Draft anchor has no saved button",
    );
    await stack.locator(markerSelector).first().click({ button: "right" });
    assert.equal(
      await page
        .getByText("Delete camera aim keyframe", { exact: true })
        .count(),
      0,
    );
    assert.equal(
      await page
        .getByText("Delete camera orientation keyframe", { exact: true })
        .count(),
      0,
    );
    const originalCanvas = await page.locator("canvas").elementHandle();
    await captureFrame("after");
    await button("Before").click();
    await pressed("Before").waitFor();
    await checkLanes("before");
    await captureFrame("before");
    assert.deepEqual(
      frames.before.camera,
      frames.after.camera,
      "Orbit pose must be fixed across comparisons",
    );
    assert.ok(
      Math.abs(frames.before.x - config.independentX) < 1e-6,
      "Independent proposal stays composed",
    );
    await button("View from trajectory camera").click();
    await verifyScrub("before");
    await button("After").click();
    await pressed("After").waitFor();
    await checkLanes("after");
    await verifyScrub("after");
    await button("Play").click();
    await page.waitForFunction(() => {
      const f = window.readReviewFrame?.();
      return (
        f?.playback.playing &&
        f.playback.pathPosition > 0.78 &&
        f.camera[0] > 1.65
      );
    });
    await button("Pause").click();
    assert.equal(
      await originalCanvas.evaluate(
        (canvas) => canvas === document.querySelector("canvas"),
      ),
      true,
    );
    assert.deepEqual(writes, [], "Review cannot trigger ordinary mutations");
    const saved = await fetch(`${backend}${root}/trajectory/compiled`, {
      headers: auth,
    });
    assert.equal(saved.headers.get("ETag"), etag);
    assert.deepEqual(await saved.json(), config.before);
    assert.equal(
      reads.get(
        `${root}/${guest ? "public-comment-scene-diffs" : "comment-scene-diffs"}`,
      ),
      200,
    );
    if (guest) assert.equal(await apply.count(), 0);
    if (!capture && !guest) {
      await button("Return to orbit camera").click();
      await pressed("After").waitFor();
      allowApply = true;
      await apply.click();
      await page
        .getByText("Scene proposal applied.", { exact: true })
        .waitFor();
      await page.waitForFunction(() => !window.readReviewFrame?.().held);
      await savedAnchor.waitFor();
      assert.equal(await savedAnchor.count(), 1);
      assert.deepEqual(writes, [
        {
          method: "POST",
          path: applyPath,
          etag,
          body: { revision: 1 },
          status: 200,
        },
      ]);
      await page.reload({ waitUntil: "commit" });
      await page.waitForFunction(() =>
        window.readReviewFrame?.().ids.includes("trajectory"),
      );
      await frameOrbit();
      await savedAnchor.waitFor();
      await selectRoute();
      await checkLanes("after");
      assert.equal(
        await page.getByText("Read-only comparison", { exact: true }).count(),
        0,
      );
      await button("View from trajectory camera").click();
      await verifyScrub("reloaded");
      frames.reloaded = await frame();
    } else assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
    const receipt = {
      guest,
      viewport,
      lanes,
      frames,
      reads: Object.fromEntries(reads),
      writes,
      errors,
    };
    if (capture)
      await writeFile(
        join(capture, "timelines-browser.json"),
        JSON.stringify(receipt, null, 2),
      );
    console.log(JSON.stringify(receipt));
  } catch (error) {
    console.error(
      JSON.stringify({
        diagnostic: await frame().catch(() => null),
        reads: Object.fromEntries(reads),
        writes,
        errors,
      }),
    );
    throw error;
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.close();
  }
}
