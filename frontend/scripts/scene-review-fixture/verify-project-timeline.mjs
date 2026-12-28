import assert from "node:assert/strict";

export async function verifyProjectTimeline({
  browser,
  origin,
  token,
  config,
}) {
  const { project, backend, layout, anchorIds } = config;
  const mobile = layout === "mobile";
  const page = await browser.newPage({
    viewport: mobile
      ? { width: 393, height: 852 }
      : { width: 1100, height: 760 },
    deviceScaleFactor: 1,
    serviceWorkers: "block",
    isMobile: mobile,
    hasTouch: mobile,
  });
  page.setDefaultTimeout(18000);
  const root = `/api/v1/projects/${project}`;
  const auth = { Authorization: `Bearer ${token}` };
  const writes = [];
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort("blockedbyclient");
    if (!url.pathname.startsWith("/api/v1/")) return route.continue();
    if (url.pathname === `${root}/events`) return route.abort();
    if (request.method() !== "GET") {
      writes.push({
        path: url.pathname,
        method: request.method(),
        body: request.postDataJSON(),
      });
      assert.equal(url.pathname, `${root}/timeline`);
      assert.equal(request.method(), "PATCH");
      assert.match(request.headers()["if-match"], /^"\d+"$/);
    }
    const response = await route.fetch({
      url: `${backend}${url.pathname}${url.search}`,
      headers: { ...request.headers(), connection: "close", ...auth },
      maxRedirects: 0,
      maxRetries: 0,
    });
    if (request.method() === "PATCH") assert.equal(response.status(), 200);
    return route.fulfill({ response });
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const press = async (control) => (mobile ? control.tap() : control.click());
  const scrub = page.getByRole("slider", { name: "Playback position" });
  const frame = () => page.evaluate(() => window.readReviewFrame());
  const ready = async () => {
    await page.waitForFunction(
      () => window.readReviewFrame?.().backend === "webgl",
    );
    await scrub.waitFor();
  };
  const seek = async (seconds) => {
    await scrub.fill(String(seconds));
    await page.waitForFunction(
      (t) => window.readReviewFrame().playback.elapsed === t,
      seconds,
    );
  };
  const read = async () => {
    const response = await fetch(`${backend}${root}/trajectory/compiled`);
    assert.equal(response.status, 200);
    return { data: await response.json(), etag: response.headers.get("etag") };
  };
  const url = `${origin}/scripts/scene-review-fixture/http.html?project=${project}&trajectory=1&layout=${layout}`;
  let phase = "no route";
  try {
    await page.goto(url, { waitUntil: "commit" });
    await ready();
    assert.equal(
      await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches),
      mobile,
    );
    assert.equal(
      await button("View from trajectory camera").isDisabled(),
      true,
    );
    assert.equal(await scrub.getAttribute("max"), "6");
    await seek(1);
    const stationary = (await frame()).camera;
    await press(button("Play"));
    await page.waitForFunction(
      () => window.readReviewFrame().playback.elapsed > 1.15,
    );
    await press(button("Pause"));
    const paused = await frame();
    assert.deepEqual(paused.camera, stationary);
    await seek(0.75);
    assert.deepEqual((await frame()).camera, stationary);
    assert.equal(writes.length, 0);

    phase = "attach route and author progress";
    const before = await read();
    const added = await fetch(`${backend}${root}/segments/spline`, {
      method: "POST",
      headers: {
        ...auth,
        "Content-Type": "application/json",
        "If-Match": before.etag,
      },
      body: JSON.stringify({ anchor_ids: anchorIds }),
    });
    assert.equal(added.status, 201);
    await page.reload({ waitUntil: "commit" });
    await ready();
    assert.equal(await scrub.getAttribute("max"), "6");
    const settings = page.getByText("Timeline settings", { exact: true });
    await press(settings);
    await page.getByLabel("Duration (s)", { exact: true }).fill("7");
    await press(button("Save duration"));
    await page.waitForFunction(
      () =>
        document
          .querySelector('[aria-label="Playback position"]')
          ?.getAttribute("max") === "7",
    );
    await press(button("Add camera progress"));
    await button("Disable camera progress").waitFor();
    await page.getByLabel("Time (s)", { exact: true }).fill("2");
    await page.getByLabel("Progress (0–1)", { exact: true }).fill("0.25");
    await page
      .getByLabel("Interpolation", { exact: true })
      .selectOption("hold");
    await press(button("Save progress key"));
    await button("2 s · 0.25").waitFor();
    await page.getByLabel("Time (s)", { exact: true }).fill("4");
    await page.getByLabel("Progress (0–1)", { exact: true }).fill("0.75");
    await page
      .getByLabel("Interpolation", { exact: true })
      .selectOption("linear");
    await press(button("Save progress key"));
    await button("4 s · 0.75").waitFor();
    phase = "camera pose during seek and play";
    await press(settings);
    await press(button("View from trajectory camera"));
    await seek(3.2);
    await page.waitForFunction(
      () => Math.abs(window.readReviewFrame().camera[2] - 3) < 0.05,
    );
    const direct = (await frame()).camera;
    await seek(5.5);
    await page.waitForFunction(() => window.readReviewFrame().camera[2] < 0);
    await seek(3.2);
    await page.waitForFunction(
      (expected) =>
        window
          .readReviewFrame()
          .camera.every((v, i) => Math.abs(v - expected[i]) < 1e-8),
      direct,
    );
    await seek(2.9);
    await press(button("Play"));
    await page.waitForFunction(
      () => window.readReviewFrame().playback.elapsed > 3.1,
    );
    await press(button("Pause"));
    assert.deepEqual((await frame()).camera, direct);

    phase = "disable and remove";
    await press(settings);
    const authored = await read();
    await press(button("Disable camera progress"));
    await button("Enable camera progress").waitFor();
    const disabled = await read();
    assert.equal(disabled.data.timeline.camera_progress.enabled, false);
    assert.deepEqual(
      disabled.data.timeline.camera_progress.keys,
      authored.data.timeline.camera_progress.keys,
    );
    const frozen = await frame();
    await seek(5);
    assert.deepEqual((await frame()).camera, frozen.camera);
    await press(button("Enable camera progress"));
    await button("Disable camera progress").waitFor();
    await press(button("Remove camera progress"));
    await button("Add camera progress").waitFor();
    const removed = await read();
    assert.equal(removed.data.timeline.camera_progress, null);
    assert.deepEqual(
      removed.data.position_segments,
      authored.data.position_segments,
    );
    assert.deepEqual(
      removed.data.timeline.orientation,
      before.data.timeline.orientation,
    );
    assert.deepEqual(
      removed.data.timeline.depth_of_field,
      before.data.timeline.depth_of_field,
    );
    assert.equal(removed.data.timeline.duration_seconds, 7);
    assert.equal((await frame()).playback.elapsed, 5);
    assert.equal(writes.length, 7);
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        layout,
        renderer: "webgl/SwiftShader",
        noRoute: paused.playback.elapsed,
        directPose: direct,
        writes: writes.map(({ method, path, body }) => [
          method,
          path,
          Object.keys(body),
        ]),
        duration: removed.data.timeline.duration_seconds,
      }),
    );
  } catch (error) {
    console.error(
      `Project timeline: ${layout}, ${phase}, ${writes.length} timeline writes`,
    );
    throw error;
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.close();
  }
}
