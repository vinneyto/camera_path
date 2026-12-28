import assert from "node:assert/strict";

export async function verifyProjectTimeline({
  browser,
  origin,
  token,
  config,
}) {
  const { project, backend, layout, anchorIds, focusIds, deletedFocusId } =
    config;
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
  const settings = page.getByText("Timeline settings", { exact: true });
  const frame = () => page.evaluate(() => window.readReviewFrame());
  const ready = async () => {
    await page.waitForFunction(
      () => window.readReviewFrame?.().backend === "webgl",
    );
    await scrub.waitFor();
  };
  const afterDraw = () =>
    page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
  const seek = async (seconds) => {
    await scrub.fill(String(seconds));
    await page.waitForFunction(
      (t) => window.readReviewFrame().playback.elapsed === t,
      seconds,
    );
    await afterDraw();
  };
  const read = async () => {
    const response = await fetch(`${backend}${root}/trajectory/compiled`);
    assert.equal(response.status, 200);
    return { data: await response.json(), etag: response.headers.get("etag") };
  };
  const url = `${origin}/scripts/scene-review-fixture/http.html?project=${project}&trajectory=1&layout=${layout}`;
  const position = (camera) => camera.slice(0, 3);
  const angle = (a, b) =>
    2 *
    Math.acos(
      Math.min(
        1,
        Math.abs(a.slice(3).reduce((dot, v, i) => dot + v * b[i + 3], 0)),
      ),
    );
  const playFor = async (until) => {
    await press(button("Play"));
    await page.waitForFunction(
      (seconds) => window.readReviewFrame().playback.elapsed > seconds,
      until,
    );
    await press(button("Pause"));
    await afterDraw();
    return frame();
  };
  const checkStationary = async (label) => {
    const writeCount = writes.length;
    await seek(1);
    const early = (await frame()).camera;
    const played = await playFor(1.4);
    assert.deepEqual(position(played.camera), position(early), label);
    const yawPerSecond = (50 * Math.PI) / 180 / 6;
    assert.ok(
      Math.abs(
        angle(early, played.camera) -
          yawPerSecond * (played.playback.elapsed - 1),
      ) < 1e-6,
      label,
    );
    await seek(4);
    const later = (await frame()).camera;
    assert.deepEqual(position(later), position(early), label);
    assert.ok(Math.abs(angle(later, early) - 3 * yawPerSecond) < 1e-6, label);
    await seek(1);
    assert.deepEqual((await frame()).camera, early, label);
    assert.equal(writes.length, writeCount, label);
    return { position: position(early), yawDelta: angle(later, early) };
  };
  let phase = "no route";
  try {
    await page.goto(url, { waitUntil: "commit" });
    await ready();
    assert.equal(
      await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches),
      mobile,
    );
    assert.equal(await scrub.getAttribute("max"), "6");
    if (config.timelineScenario === "focus") {
      phase = "focus authoring and repair";
      await press(settings);
      const target = page.getByLabel("Focus target", { exact: true });
      const time = page.getByLabel("Focus time (s)", { exact: true });
      await target
        .getByRole("option", { name: "Focus A", exact: true })
        .waitFor({ state: "attached", timeout: 5000 });
      assert.equal(
        await target.locator(`option[value="${deletedFocusId}"]`).count(),
        0,
      );
      const save = async (point, expected, timeValue, bokeh = 7) => {
        await time.fill(String(timeValue));
        await page.getByLabel("Bokeh", { exact: true }).fill(String(bokeh));
        await target.selectOption(point);
        const [reply] = await Promise.all([
          page.waitForResponse(
            (response) =>
              response.url().endsWith(`${root}/timeline`) &&
              response.request().method() === "PATCH",
          ),
          press(button("Save depth of field key")),
        ]);
        assert.equal(reply.status(), 200);
        const saved = await read();
        const key = saved.data.timeline.depth_of_field.keys.find(
          (key) => key.time_seconds === timeValue,
        );
        assert.deepEqual(key.focus, expected);
        assert.equal(key.bokeh_scale, bokeh);
        await button("Discard draft").waitFor({ state: "detached" });
        return key;
      };
      const point = (scene_point_id) => ({
        kind: "scene_point",
        scene_point_id,
      });
      await save(focusIds[0], point(focusIds[0]), 5);
      assert.deepEqual(
        (await read()).data.timeline.depth_of_field.keys[0].focus,
        point(deletedFocusId),
      );
      await page
        .getByText("Missing target · center fallback", { exact: true })
        .waitFor();
      await press(button("3 s · bokeh 7"));
      assert.equal(await time.inputValue(), "3");
      const repaired = await save(focusIds[0], point(focusIds[0]), 3);
      assert.equal(repaired.id, "shared");
      assert.deepEqual(repaired.focus_position, [2, 3, 4]);
      const replaced = await save(focusIds[1], point(focusIds[1]), 5, 8);
      const cleared = await save("center", { kind: "center_weighted_9" }, 5, 8);
      assert.equal(replaced.id, cleared.id);
      assert.equal(writes.length, 4);
      assert.deepEqual(errors, []);
      console.log(
        JSON.stringify({
          layout,
          scenario: "focus",
          writes: writes.length,
          repaired: repaired.id,
          cleared: cleared.id,
        }),
      );
      return;
    }

    const cameraView = button("View from trajectory camera");
    if (config.timelineScenario === "legacy-yaw") {
      phase = "moving legacy yaw at 30 degrees";
      const manual = (await frame()).camera;
      await press(cameraView);
      await seek(1);
      const earlyMoving = (await frame()).camera;
      await seek(2);
      const legacy = (await frame()).camera;
      assert.notDeepEqual(position(legacy), position(earlyMoving));
      assert.ok(Math.abs(legacy[4] - Math.sin(Math.PI / 12)) < 1e-10);
      assert.ok(Math.abs(legacy[6] - Math.cos(Math.PI / 12)) < 1e-10);

      phase = "stopping legacy progress without a pose jump";
      await press(settings);
      await press(button("Remove camera progress"));
      await button("Add camera progress").waitFor();
      await afterDraw();
      assert.deepEqual((await frame()).camera, legacy);
      await press(button("Use seconds orientation"));
      const orientation = page.getByRole("region", {
        name: "Seconds orientation track",
      });
      const saveYaw = async (time, yaw) => {
        await orientation.getByLabel("Orientation time (s)").fill(String(time));
        await orientation.getByLabel("Yaw (°)").fill(String(yaw));
        await orientation
          .getByLabel("Orientation interpolation")
          .selectOption("linear");
        await press(button("Save orientation key"));
        await button(`${time} s · ${yaw}° yaw`).waitFor();
        await afterDraw();
      };
      phase = "same seconds yaw must preserve the exact last moving pose";
      await saveYaw(2, 30);
      const sameYaw = (await frame()).camera;
      const transitionDegrees = (angle(legacy, sameYaw) * 180) / Math.PI;
      console.log(
        JSON.stringify({ layout, legacy, sameYaw, transitionDegrees }),
      );
      assert.deepEqual(sameYaw, legacy);
      await saveYaw(5, 65);
      await press(settings);
      await seek(5);
      const late = (await frame()).camera;
      assert.deepEqual(position(late), position(legacy));
      assert.ok(Math.abs(angle(legacy, late) - (35 * Math.PI) / 180) < 1e-6);
      await seek(2);
      assert.deepEqual((await frame()).camera, legacy);
      await press(button("Return to orbit camera"));
      await afterDraw();
      assert.deepEqual((await frame()).camera, manual);
      assert.equal(writes.length, 4);
      assert.deepEqual(errors, []);
      return;
    }
    assert.equal(await cameraView.isDisabled(), true);
    await seek(1);
    const stationary = (await frame()).camera;
    const paused = await playFor(1.15);
    assert.deepEqual(paused.camera, stationary);
    await seek(0.75);
    assert.deepEqual((await frame()).camera, stationary);
    assert.equal(writes.length, 0);

    phase = "stationary orientation without route";
    await press(settings);
    const orientation = page.getByRole("region", {
      name: "Seconds orientation track",
    });
    for (const [time, yaw] of [
      [0, 0],
      [6, 50],
    ]) {
      await orientation.getByLabel("Orientation time (s)").fill(String(time));
      await orientation.getByLabel("Yaw (°)").fill(String(yaw));
      await orientation
        .getByLabel("Orientation interpolation")
        .selectOption("linear");
      await press(button("Save orientation key"));
      await button(`${time} s · ${yaw}° yaw`).waitFor();
    }
    await press(settings);
    assert.equal(
      await cameraView.isEnabled(),
      true,
      "authored yaw keys must enable rotation without a route",
    );
    await press(cameraView);
    const stationaryNoRoute = await checkStationary("no route");
    assert.deepEqual(stationaryNoRoute.position, position(stationary));
    await press(button("Return to orbit camera"));
    await afterDraw();
    assert.deepEqual((await frame()).camera, stationary);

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
    const attachedTag = added.headers.get("etag");
    assert.match(attachedTag, /^"\d+"$/);
    const [compiled] = await Promise.all([
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === `${root}/trajectory/compiled` &&
          response.status() === 200 &&
          response.headers().etag === attachedTag,
      ),
      page.reload({ waitUntil: "commit" }),
    ]);
    assert.equal((await compiled.json()).timeline.duration_seconds, 6);
    await ready();
    // The canvas and fallback slider can mount before the compiled clock.
    await page.waitForFunction(
      () =>
        document
          .querySelector('[aria-label="Playback position"]')
          ?.getAttribute("max") === "6",
    );
    await press(cameraView);
    const missingMotion = await checkStationary("route with absent motion");
    await press(button("Return to orbit camera"));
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
    for (const [time, progress, interpolation] of [
      [2, "0.25", "hold"],
      [4, "0.75", "linear"],
    ]) {
      await page.getByLabel("Time (s)", { exact: true }).fill(String(time));
      await page.getByLabel("Progress (0–1)", { exact: true }).fill(progress);
      await page
        .getByLabel("Interpolation", { exact: true })
        .selectOption(interpolation);
      await press(button("Save progress key"));
      await button(`${time} s · ${progress}`).waitFor();
    }

    phase = "camera pose during seek and play";
    await press(settings);
    await press(cameraView);
    await seek(3.2);
    const direct = (await frame()).camera;
    assert.ok(Math.abs(direct[2] - 3) < 0.05);
    await seek(5.5);
    assert.ok((await frame()).camera[2] < 0);
    await seek(3.2);
    assert.deepEqual((await frame()).camera, direct);
    await seek(2.9);
    assert.deepEqual(position((await playFor(3.1)).camera), position(direct));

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
    await press(settings);
    const disabledMotion = await checkStationary("disabled progress");
    assert.deepEqual(disabledMotion.position, position(direct));
    await press(settings);
    await press(button("Enable camera progress"));
    await button("Disable camera progress").waitFor();
    await afterDraw();
    const beforeRemoval = (await frame()).camera;
    await press(button("Remove camera progress"));
    await button("Add camera progress").waitFor();
    await press(settings);
    const removed = await read();
    assert.equal(removed.data.timeline.camera_progress, null);
    const removedMotion = await checkStationary("removed progress");
    assert.deepEqual(removedMotion.position, position(beforeRemoval));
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
    phase = "retire orientation contribution without replacing the held frame";
    await press(settings);
    await press(button("Restore legacy orientation"));
    await button("Use seconds orientation").waitFor();
    await press(settings);
    await afterDraw();
    const released = (await frame()).camera;
    await seek(4.5);
    assert.deepEqual((await frame()).camera, released);
    assert.equal((await frame()).cameraMode, "trajectory");
    assert.equal(writes.length, 10);
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        layout,
        renderer: "webgl/SwiftShader",
        noContributor: paused.playback.elapsed,
        directPose: direct,
        stationaryNoRoute,
        missingMotion,
        disabledMotion,
        removedMotion,
        writes: writes.length,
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
