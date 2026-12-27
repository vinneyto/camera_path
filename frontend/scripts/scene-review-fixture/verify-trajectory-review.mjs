import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";

export async function verifyTrajectoryReview({
  browser,
  origin,
  token,
  config,
}) {
  const {
    project,
    backend,
    title,
    applyPath,
    etag,
    trajectoryCase,
    independent,
    independentX,
    capture,
  } = config;
  const saved = trajectoryCase !== "empty";
  const stale = trajectoryCase === "stale";
  const viewport = { width: 1100, height: 680 };
  const page = await browser.newPage({
    viewport,
    deviceScaleFactor: 1,
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(20000);
  const auth = { Authorization: `Bearer ${token}` };
  const writes = [];
  const reads = new Map();
  const errors = [];
  const pending = new Set();
  let allowApply = false;
  let draining = false;
  const projectPath = `/api/v1/projects/${project}`;
  const routeId = "trajectory";
  page.on("pageerror", (error) => errors.push(error.message));
  async function proxy(route) {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort("blockedbyclient");
    if (!url.pathname.startsWith("/api/v1/")) return route.continue();
    if (draining) return route.abort();
    const method = request.method();
    const path = url.pathname;
    if (method !== "GET") {
      writes.push({
        method,
        path,
        etag: request.headers()["if-match"],
        body: request.postDataJSON(),
      });
      if (
        !allowApply ||
        path !== applyPath ||
        method !== "POST" ||
        writes.length !== 1
      )
        return route.abort("blockedbyclient");
      if (stale) {
        const changed = await fetch(`${backend}${projectPath}`, {
          method: "PATCH",
          headers: {
            ...auth,
            "If-Match": etag,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ name: "Concurrent synthetic change" }),
        });
        assert.equal(changed.status, 200);
      }
    }
    const response = await route.fetch({
      url: `${backend}${path}${url.search}`,
      headers: { ...request.headers(), ...auth, connection: "close" },
      maxRedirects: 0,
      maxRetries: 0,
    });
    if (method === "GET") {
      const group = path.replace(projectPath, "<project>");
      reads.set(group, (reads.get(group) ?? 0) + 1);
    } else writes.at(-1).status = response.status();
    if (response.headers()["content-type"]?.startsWith("application/json"))
      return route.fulfill({
        response,
        body: (await response.text()).replaceAll(`${backend}/`, "/"),
      });
    return route.fulfill({ response });
  }
  await page.route("**/*", (route) => {
    const job = proxy(route);
    pending.add(job);
    return job.finally(() => pending.delete(job));
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const pressed = (name) =>
    button(name).and(page.locator('[aria-pressed="true"]'));
  const apply = button("Apply changes");
  const inThread = page.getByRole("region", { name: "Pipeline draft" });
  const toggle = button("View from trajectory camera");
  const orbit = button("Return to orbit camera");
  const frame = () => page.evaluate(() => window.readReviewFrame?.());
  const waitRoute = (present) =>
    page.waitForFunction(
      ({ independentX, present, routeId }) => {
        const frame = window.readReviewFrame?.();
        return (
          frame?.backend === "webgl" &&
          frame.ids.includes(routeId) === present &&
          Math.abs(frame.x - independentX) < 1e-6
        );
      },
      { independentX, present, routeId },
    );
  const checkPose = (z, minX, maxX) =>
    page.waitForFunction(
      ({ z, minX, maxX }) => {
        const f = window.readReviewFrame?.();
        return (
          f?.cameraMode === "trajectory" &&
          Math.abs(f.camera[1] - 1) < 0.03 &&
          Math.abs(f.camera[2] - z) < 0.03 &&
          f.camera[0] >= minX &&
          f.camera[0] <= maxX &&
          f.forward[0] > 0.98
        );
      },
      { z, minX, maxX },
    );
  const comparePose = (a, b) => {
    assert.ok(
      a.camera.every((x, i) => Math.abs(x - b.camera[i]) < 1e-4),
      "comparison must keep the orbit pose",
    );
  };
  const frames = {};
  async function screenshot(label) {
    if (!capture) return;
    await mkdir(capture, { recursive: true });
    await page.screenshot({
      path: join(capture, `${trajectoryCase}-${label}.png`),
      animations: "disabled",
    });
  }
  try {
    await page.addInitScript(() =>
      localStorage.setItem("camera-path-theme", "dark"),
    );
    await page.goto(
      `${origin}/scripts/scene-review-fixture/http.html?${new URLSearchParams({ project, model: independent, trajectory: "1" })}`,
      { waitUntil: "commit" },
    );
    await page.waitForFunction(() => window.readReviewFrame, null, {
      timeout: 45000,
    });
    await button(`Open comment: ${title}`).click({ timeout: 45000 });
    await pressed("After").waitFor();
    await inThread
      .getByText("Proposed input for a blue camera scene")
      .waitFor();
    await page.evaluate(async () => {
      await window.editor.ready();
      window.editor.setCamera({
        ...window.editor.getCamera(),
        position: [0, 5, 12],
        target: [0, 1, 0],
      });
      await window.editor.waitForFrame();
    });
    await waitRoute(true);
    const canvas = await page.locator("canvas").elementHandle();
    const afterProbe = await frame();
    await screenshot("after");

    await button("Before").click();
    await pressed("Before").waitFor();
    await inThread
      .getByText(saved ? "Saved baseline input" : "No saved pipeline draft.")
      .waitFor();
    await waitRoute(saved);
    const beforeProbe = await frame();
    comparePose(afterProbe, beforeProbe);
    assert.equal(await toggle.isEnabled(), saved);
    await screenshot("before");
    frames.before = beforeProbe;
    frames.after = afterProbe;

    if (saved) {
      await toggle.click();
      await checkPose(4, -3.1, -2.9);
      frames.savedCamera = await frame();
      await orbit.click();
    }
    await button("After").click();
    await pressed("After").waitFor();
    await waitRoute(true);
    const hit = await page.evaluate(() => window.placementSample([1.5, 1, 0]));
    assert.equal(
      hit.onCanvas,
      true,
      "route point must be visibly clickable on the canvas",
    );
    await page.mouse.click(hit.x, hit.y);
    await page.getByText("Read-only comparison", { exact: true }).waitFor();
    assert.equal((await frame()).selectedTrajectory, true);
    await page.mouse.click(hit.x, hit.y, { button: "right" });
    assert.equal(
      await page.getByText("Delete trajectory", { exact: true }).count(),
      0,
    );
    assert.equal(
      await pressed("After").count(),
      1,
      "selection must not close the reviewed thread",
    );
    await toggle.click();
    await checkPose(0, -3.1, -2.9);
    const scrub = page.getByRole("slider", { name: "Playback position" });
    await scrub.fill("0.5");
    await checkPose(0, -0.07, 0.07);
    frames.scrub = await frame();
    await screenshot("camera-view");
    await button("Play").click();
    await checkPose(0, 0.18, 2.8);
    frames.play = await frame();
    // Compare while playing: a route switch must stop playback and use the new side,
    // including the safe orbit fallback if Before has no route at all.
    await button("Before").click();
    await pressed("Before").waitFor();
    if (saved) {
      await checkPose(4, -3.1, -2.9);
      await orbit.click();
    } else await toggle.and(page.locator("button:disabled")).waitFor();
    assert.equal((await frame()).playback.playing, false);
    assert.equal(
      await canvas.evaluate((el) => el === document.querySelector("canvas")),
      true,
    );
    assert.deepEqual(
      writes,
      [],
      "comparison, selecting, Camera View, seeking and playing are read-only",
    );
    assert.ok(reads.get("<project>/trajectory/compiled") >= 1);
    assert.ok(reads.get("<project>/comment-scene-diffs") >= 1);
    if (!capture) {
      allowApply = true;
      await apply.click();
      if (stale)
        await page
          .getByRole("alert")
          .filter({ hasText: "The proposal was not applied" })
          .waitFor();
      else {
        await page
          .getByText("Scene proposal applied.", { exact: true })
          .waitFor();
        await page.waitForFunction(() => !window.readReviewFrame?.().held);
        await toggle.and(page.locator("button:enabled")).waitFor();
      }
      assert.deepEqual(writes, [
        {
          method: "POST",
          path: applyPath,
          etag,
          body: { revision: 1 },
          status: stale ? 409 : 200,
        },
      ]);
    }
    assert.deepEqual(errors, []);
    const receipt = {
      trajectoryCase,
      viewport,
      frames,
      reads: Object.fromEntries(reads),
      writes,
      errors,
    };
    if (capture)
      await writeFile(
        join(capture, `${trajectoryCase}-browser.json`),
        JSON.stringify(receipt, null, 2),
      );
    console.log(JSON.stringify(receipt));
  } catch (error) {
    console.error(
      JSON.stringify({
        diagnostic: await frame().catch(() => null),
        writes,
        errors,
        reads: Object.fromEntries(reads),
      }),
    );
    throw error;
  } finally {
    draining = true;
    await Promise.allSettled([...pending]);
    await page.close();
  }
}
