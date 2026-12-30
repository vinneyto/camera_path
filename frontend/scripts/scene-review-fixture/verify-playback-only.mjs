import assert from "node:assert/strict";

export async function verifyPlaybackOnly({
  browser,
  origin,
  token,
  config,
  playbackLidar,
}) {
  const { backend, project, layout, anchorIds, focusId, comment, commentId } =
    config;
  const { workspaceLidarFailure } = config;
  const root = `/api/v1/projects/${project}`;
  const canonical = `${root}/trajectory/compiled`;
  const lidarPath = `${root}/camera/lidar`;
  const commentThread = `${root}/comment-pins/${commentId}/thread`;
  const mobile = layout === "mobile";
  const page = await browser.newPage({
    viewport: mobile
      ? { width: 393, height: 852 }
      : { width: 1100, height: 760 },
    isMobile: mobile,
    hasTouch: mobile,
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(35000);
  const writes = [];
  const errors = [];
  let lidarUnavailable = false;
  const lidarReads = [];
  page.on("pageerror", (error) => errors.push(error.message));
  if (playbackLidar || workspaceLidarFailure) {
    await page.addInitScript(
      ({ lidarPath, eventPath }) => {
        const observed = (window.observeLidarCatchup = []);
        const request = window.fetch.bind(window);
        window.fetch = async (input, options) => {
          const response = await request(input, options);
          if (new URL(response.url).pathname === lidarPath) {
            const json = response.json.bind(response);
            response.json = () => {
              observed.push(["reading", response.headers.get("ETag")]);
              return json();
            };
          }
          return response;
        };
        const EventStream = window.EventSource;
        const streams = (window.observeLidarStreams = []);
        window.EventSource = class extends EventStream {
          constructor(url, options) {
            super(url, options);
            if (new URL(url, location.href).pathname === eventPath) {
              streams.push(this);
              this.addEventListener("project-revision", ({ data }) => {
                observed.push(["revision", JSON.parse(data).revision]);
              });
            }
          }
        };
      },
      { lidarPath, eventPath: `${root}/events` },
    );
  }
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort("blockedbyclient");
    if (
      !url.pathname.startsWith("/api/v1/") ||
      url.pathname === `${root}/events`
    )
      return route.continue();
    if (request.method() !== "GET") {
      writes.push(`${request.method()} ${url.pathname}`);
      return route.abort("blockedbyclient");
    }
    if (playbackLidar && url.pathname === lidarPath) return route.continue();
    if (
      workspaceLidarFailure &&
      url.pathname === lidarPath &&
      lidarUnavailable
    ) {
      lidarReads.push({ status: 503 });
      return route.fulfill({
        status: 503,
        json: { detail: "Fixture LiDAR outage" },
      });
    }
    const response = await route.fetch({
      url: `${backend}${url.pathname}${url.search}`,
      headers: {
        ...request.headers(),
        ...((url.pathname === "/api/v1/auth/session" ||
          (workspaceLidarFailure &&
            url.pathname === "/api/v1/inference/status") ||
          url.pathname === commentThread ||
          url.pathname === `${root}/comment-scene-diffs`) && {
          Authorization: `Bearer ${token}`,
        }),
      },
    });
    if (workspaceLidarFailure && url.pathname === lidarPath)
      lidarReads.push({
        status: response.status(),
        etag: response.headers().etag,
      });
    return route.fulfill({ response });
  });
  const panel = page.locator("[data-project-timeline]");
  const scrub = page.getByRole("slider", { name: "Playback position" });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const press = (control) => (mobile ? control.tap() : control.click());
  const layoutState = () =>
    page.locator("[data-project-scene]").evaluate((node) => {
      const styles = getComputedStyle(node);
      return {
        overlay: styles.getPropertyValue("--project-bottom-overlay").trim(),
        inset: styles.getPropertyValue("--project-timeline-inset").trim(),
      };
    });
  const absent = async (label) => {
    assert.equal(await panel.count(), 0, `${label}: timeline panel exists`);
    assert.equal(await scrub.count(), 0, label);
    assert.deepEqual(await layoutState(), { overlay: "0px", inset: "" }, label);
  };
  const present = async () => {
    await scrub.waitFor();
    await page.waitForFunction(() => {
      const node = document.querySelector("[data-project-scene]");
      return (
        parseFloat(
          getComputedStyle(node).getPropertyValue("--project-bottom-overlay"),
        ) > 0
      );
    });
    assert.notEqual((await layoutState()).inset, "");
    assert.equal(
      await page.getByText("Timeline settings", { exact: true }).count(),
      0,
    );
    assert.equal(
      await panel.locator("form, details, [role=menuitem]").count(),
      0,
    );
  };
  const read = async () => {
    const response = await fetch(`${backend}${canonical}`);
    assert.equal(response.status, 200);
    return { data: await response.json(), etag: response.headers.get("etag") };
  };
  const change = async (method, path, body, status = 200) => {
    const old = await read();
    const refreshed = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === canonical &&
        r.ok() &&
        r.headers().etag !== old.etag,
    );
    // Keep an HTTP assertion from being masked by the waiter rejecting at teardown.
    void refreshed.catch(() => {});
    const response = await fetch(`${backend}${root}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "If-Match": old.etag,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    assert.equal(
      response.status,
      status,
      response.status === status ? undefined : await response.text(),
    );
    const saved = await read();
    assert.equal(saved.etag, response.headers.get("etag"));
    assert.equal((await refreshed).headers().etag, saved.etag);
    await page.waitForFunction(
      (revision) => window.readReviewFrame?.()?.trajectoryRevision === revision,
      saved.data.revision,
    );
    await page.evaluate(() => new Promise(requestAnimationFrame));
    return saved.data;
  };
  const patch = (body) => change("PATCH", "/timeline", body);
  const seek = async (seconds) => {
    await scrub.fill(String(seconds));
    await page.waitForFunction(
      (t) => window.readReviewFrame().playback.elapsed === t,
      seconds,
    );
    await page.evaluate(() => new Promise(requestAnimationFrame));
  };
  const frame = () => page.evaluate(() => window.readReviewFrame());
  const isFocused = (key) =>
    key.evaluate((node) => node === document.activeElement);
  const railLine = (lane) =>
    lane.locator("svg line").evaluate((line) => {
      const { x, y, width, height } = line.getBoundingClientRect();
      return { x, y, width, height };
    });
  const center = async (key) => {
    const { x, y, width, height } = await key.boundingBox();
    return { x: x + width / 2, y: y + height / 2 };
  };
  async function verifyNearbyKeys(lane, first, second, duration) {
    await first.waitFor();
    await second.waitFor();
    const saved = await read();
    const rail = await railLine(lane);
    const authoredX = (t) => rail.x + (rail.width * t) / duration;
    const a = await center(first);
    const b = await center(second);
    assert.ok(Math.abs(a.y - rail.y) < 1, "first key must sit on the rail");
    assert.ok(Math.abs(b.y - rail.y) < 1, "second key must sit on the rail");
    assert.ok(a.x < authoredX(2) - 1, "first key must move slightly left");
    assert.ok(b.x > authoredX(2.05) + 1, "second key must move slightly right");
    assert.ok(authoredX(2) - a.x <= 24 && b.x - authoredX(2.05) <= 24);
    await seek(0);
    for (const [key, time] of [
      [second, 2.05],
      [first, 2],
    ]) {
      assert.equal(
        await key.evaluate((node) => {
          const box = node.getBoundingClientRect();
          return (
            document
              .elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
              ?.closest("button") === node
          );
        }),
        true,
        "each key's native center must hit its own button",
      );
      await press(key);
      await page.waitForFunction(
        (expected) => window.readReviewFrame().playback.elapsed === expected,
        time,
      );
      assert.equal((await frame()).playback.elapsed, time);
      const playhead = await panel
        .locator("[data-seconds-playhead]")
        .boundingBox();
      assert.ok(Math.abs(playhead.x - authoredX(time)) < 1);
    }
    assert.deepEqual(await read(), saved);
    assert.deepEqual(writes, []);
    console.log(
      `CP510_NEARBY_KEYS=${JSON.stringify({ layout, lane: await lane.getAttribute("aria-label"), rail, a, b, times: [2, 2.05] })}`,
    );
  }
  const angle = (a, b) =>
    2 *
    Math.acos(
      Math.min(
        1,
        Math.abs(
          a.slice(3).reduce((sum, value, i) => sum + value * b[i + 3], 0),
        ),
      ),
    );
  async function verifySharedAxis() {
    await patch({ camera_progress: "legacy" });
    await present();
    await press(button("Expand timeline"));
    const stack = panel.locator('[aria-label="Trajectory keyframe timelines"]');
    const progress = stack.getByRole("region", {
      name: "Camera progress track",
    });
    await progress.getByText("Follows route").waitFor();
    assert.deepEqual(
      await stack
        .locator("[data-timeline-track]")
        .evaluateAll((lanes) =>
          lanes.map((lane) => lane.dataset.timelineTrack),
        ),
      ["legacy-camera-progress"],
    );
    assert.ok((await progress.locator("svg line").boundingBox()).width > 0);

    await change(
      "POST",
      "/motion/keyframes",
      {
        path_position: 0,
        speed: 1,
        interpolation_to_next: "hold",
      },
      201,
    );
    await change(
      "POST",
      "/motion/keyframes",
      {
        path_position: 0.5,
        speed: 4,
        interpolation_to_next: "hold",
      },
      201,
    );
    const varying = await change(
      "POST",
      "/camera/keyframes",
      {
        path_position: 0.5,
        aim: { kind: "follow_path", direction: "backward" },
      },
      201,
    );
    const seconds = await page.evaluate(async (trajectory) => {
      const { getProjectClock } =
        await import("/packages/trajectory-math/src/lib/get-project-clock.ts");
      return getProjectClock(trajectory).secondsAtLegacyProgress(0.5);
    }, varying);
    const duration = varying.duration_seconds;
    assert.ok(
      seconds / duration > 0.75,
      "half of the route must not be half of its elapsed time",
    );
    const modernId = "same-time-as-legacy";
    await patch({
      duration_seconds: duration,
      orientation: {
        kind: "camera_orientation",
        keys: [
          { id: modernId, time_seconds: seconds, orientation: { yaw_deg: 15 } },
        ],
      },
    });
    const marker = (id) => stack.locator(`[data-keyframe-id="${id}"]`);
    const aimId = varying.camera_track.keyframes[0].id;
    const speedId = varying.motion_profile.keyframes.find(
      (key) => key.speed === 4,
    ).id;
    const range = await scrub.boundingBox();
    const expectedX = range.x + 12 + ((range.width - 24) * seconds) / duration;
    const before = await frame();
    for (const id of [aimId, modernId, speedId]) {
      const key = marker(id);
      await key.scrollIntoViewIfNeeded();
      const { x, width } = await key.boundingBox();
      assert.ok(
        Math.abs(x + width / 2 - expectedX) < 1,
        `${id} must share the elapsed x-coordinate`,
      );
      assert.equal(await key.getAttribute("aria-pressed"), null);
      await seek(0);
      if (!mobile && id === speedId) {
        await key.press("Enter");
      } else {
        await press(key);
      }
      const after = await frame();
      assert.equal(after.playback.elapsed, seconds);
      assert.equal(after.playback.pathPosition, 0.5);
      assert.equal(after.selectedTrajectory, before.selectedTrajectory);
      assert.equal(after.cameraMode, before.cameraMode);
      const playhead = await stack
        .locator("[data-seconds-playhead]")
        .boundingBox();
      assert.ok(Math.abs(playhead.x - (x + width / 2)) < 1);
    }
    if (!mobile) {
      await stack.press("ArrowLeft");
      assert.equal((await frame()).playback.elapsed, seconds - duration / 100);
      await progress.scrollIntoViewIfNeeded();
      const { y, height } = await progress.locator("svg").boundingBox();
      const x = range.x + 12 + (range.width - 24) / 4;
      await page.mouse.click(x, y + height / 2);
      assert.ok(
        Math.abs((await frame()).playback.elapsed - duration / 4) < 0.01,
      );
      await press(marker(modernId));
    }
    console.log(
      `CP510_SHARED_AXIS=${JSON.stringify({ layout, seconds, duration, expectedX, implicitLane: true })}`,
    );
  }
  let phase = "duration only";
  try {
    await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().endsWith(`${root}/events`) && response.ok(),
        { timeout: 75000 },
      ),
      page.goto(
        `${origin}/scripts/scene-review-fixture/http.html?project=${project}&trajectory=1&timelines=1&playbackOnly=1&layout=${layout}${workspaceLidarFailure ? "&workspaceLidarFailure=1" : ""}`,
        { waitUntil: "commit" },
      ),
    ]);
    await page.waitForFunction(
      () => window.readReviewFrame?.()?.backend === "webgl",
    );
    await page.waitForFunction(
      () => !!window.readReviewSession?.()?.session_id,
    );
    const initial = await read();
    await page.waitForFunction(
      (revision) => window.readReviewFrame?.()?.trajectoryRevision === revision,
      initial.data.revision,
    );
    if (workspaceLidarFailure) {
      phase = "active playback in the real project workspace";
      await page
        .getByRole("heading", { name: config.workspaceLidarFailure })
        .waitFor();
      await present();
      assert.deepEqual(await page.evaluate(() => window.readSavedLidar()), [
        initial.etag,
        null,
      ]);
      const marker = button(`Open comment: ${comment}`);
      await marker.waitFor();
      await page.evaluate(() => {
        window.initialWorkspaceScene = document.querySelector(
          "[data-project-scene]",
        );
      });
      await seek(40);
      await press(button("Play"));
      await page.waitForFunction(
        () => window.readReviewFrame().playback.elapsed > 40,
      );
      await marker.waitFor({ state: "visible" });

      phase = "last DOF removal and isolated LiDAR background retry exhaustion";
      lidarUnavailable = true;
      const removed = await patch({ depth_of_field: "legacy" });
      assert.equal(removed.revision, initial.data.revision + 1);
      assert.deepEqual(removed.camera_track.depth_of_field_keyframes, []);
      await page.waitForFunction(() => {
        const state = window.readWorkspaceLidarQuery();
        return (
          state.status === "error" &&
          state.fetchStatus === "idle" &&
          state.failures === 2
        );
      });
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          ),
      );
      const afterFailure = await page.evaluate(() => ({
        query: window.readWorkspaceLidarQuery(),
        sameScene:
          window.initialWorkspaceScene ===
          document.querySelector("[data-project-scene]"),
        streams: window.observeLidarStreams.map((stream) => stream.readyState),
        observed: window.observeLidarCatchup,
      }));
      console.log(
        `CP497_LIDAR_WORKSPACE_AFTER_503=${JSON.stringify({ layout, afterFailure, lidarReads })}`,
      );
      assert.deepEqual(afterFailure.query, {
        status: "error",
        fetchStatus: "idle",
        failures: 2,
        tag: initial.etag,
      });
      assert.ok(lidarReads.filter(({ status }) => status === 503).length >= 2);
      assert.ok(
        afterFailure.observed.some(
          ([kind, rev]) => kind === "revision" && rev === removed.revision,
        ),
      );
      assert.equal(
        afterFailure.sameScene,
        true,
        "LiDAR 503 retired the mounted ProjectWorkspace scene",
      );
      assert.deepEqual(
        afterFailure.streams,
        [1],
        "revision stream must stay open in the same workspace",
      );
      await absent("failed stale LiDAR is still pending with no inset");
      assert.equal(await button("Play").count(), 0);
      const pending = (await frame()).playback;
      assert.equal(pending.playing, true);
      assert.equal(await marker.count(), 0);
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          ),
      );
      assert.deepEqual((await frame()).playback, pending);
      await press(button("Pause"));
      await page.waitForFunction(
        () => !window.readReviewFrame().playback.playing,
      );
      assert.deepEqual((await frame()).playback, {
        ...pending,
        playing: false,
      });
      await button("Pause").waitFor({ state: "hidden" });
      await marker.waitFor();

      phase =
        "same live stream catches the next real revision after endpoint recovery";
      lidarUnavailable = false;
      const recovered = await patch({ duration_seconds: 121 });
      assert.equal(recovered.revision, removed.revision + 1);
      const tag = `"${recovered.revision}"`;
      await page.waitForFunction(
        (tag) => window.readSavedLidar()?.[0] === tag,
        tag,
      );
      assert.deepEqual(await page.evaluate(() => window.readSavedLidar()), [
        tag,
        null,
      ]);
      assert.ok(
        lidarReads.some(({ status, etag }) => status === 200 && etag === tag),
      );
      await absent("confirmed matched emptiness after recovery");
      const [opened] = await Promise.all([
        page.waitForResponse(
          (response) => response.url().endsWith(commentThread) && response.ok(),
        ),
        press(marker),
      ]);
      assert.ok(
        (await opened.json()).messages.some(({ text }) => text === comment),
      );
      await press(button(mobile ? "Close" : "Close comment"));
      const beforeReadd = (await frame()).playback;
      assert.deepEqual(beforeReadd, { ...pending, playing: false });

      phase = "track re-add stays idle until explicit Play";
      await patch({
        depth_of_field: {
          kind: "depth_of_field",
          keys: [{ id: "focus", time_seconds: 2, bokeh_scale: 8 }],
        },
      });
      await present();
      assert.deepEqual((await frame()).playback, beforeReadd);
      const recoveredStream = await page.evaluate(() => ({
        sameScene:
          window.initialWorkspaceScene ===
          document.querySelector("[data-project-scene]"),
        streams: window.observeLidarStreams.map((stream) => stream.readyState),
        observed: window.observeLidarCatchup,
      }));
      assert.equal(recoveredStream.sameScene, true);
      assert.deepEqual(recoveredStream.streams, [1]);
      const eventIndex = recoveredStream.observed.findIndex(
        ([kind, rev]) => kind === "revision" && rev === recovered.revision,
      );
      const readIndex = recoveredStream.observed.findIndex(
        ([kind, value]) => kind === "reading" && value === tag,
      );
      assert.ok(
        eventIndex >= 0 && readIndex > eventIndex,
        "live event must precede the matched recovery read",
      );
      await press(button("Play"));
      await page.waitForFunction(
        (elapsed) => window.readReviewFrame().playback.elapsed > elapsed,
        beforeReadd.elapsed,
      );
      assert.deepEqual(writes, []);
      assert.deepEqual(errors, []);
      console.log(
        `CP497_LIDAR_WORKSPACE_RECOVERED=${JSON.stringify({ layout, lidarReads, recoveredStream, beforeReadd, comments: true, explicitPlay: true, browserWrites: writes.length })}`,
      );
      return;
    }
    if (playbackLidar) {
      phase = "LiDAR headers observed while its old body is held";
      await page.waitForFunction(
        (tag) =>
          window.observeLidarCatchup.some(
            ([kind, value]) => kind === "reading" && value === tag,
          ),
        initial.etag,
      );
      assert.deepEqual(playbackLidar.reads, [
        { etag: initial.etag, bodySent: false },
      ]);
      assert.equal(
        await page.evaluate(() => window.readSavedLidar?.()),
        undefined,
      );
      assert.deepEqual(initial.data.position_segments, []);
      assert.equal(initial.data.timeline.duration_seconds, 120);
      await present();
      const marker = button(`Open comment: ${comment}`);
      await marker.waitFor();
      await seek(40);
      await press(button("Play"));
      await page.waitForFunction(
        () => window.readReviewFrame().playback.elapsed > 40,
      );
      await marker.waitFor({ state: "visible" });
      await page.evaluate(() => {
        window.lidarCatchupDocument = true;
      });

      phase =
        "only DOF track removed; revision stream and compiled read advance before LiDAR body";
      const removed = await patch({ depth_of_field: "legacy" });
      assert.equal(removed.revision, initial.data.revision + 1);
      assert.equal(removed.timeline.depth_of_field, "legacy");
      assert.deepEqual(removed.camera_track.depth_of_field_keyframes, []);
      const nextTag = `"${removed.revision}"`;
      await page.waitForFunction(
        (revision) =>
          window.observeLidarCatchup.some(
            ([kind, value]) => kind === "revision" && value === revision,
          ),
        removed.revision,
      );
      await absent("compiled removal is pending static confirmation");
      assert.deepEqual(playbackLidar.reads, [
        { etag: initial.etag, bodySent: false },
      ]);
      const pending = (await frame()).playback;
      assert.equal(
        pending.playing,
        true,
        "a recoverable gap must not auto-pause",
      );
      assert.equal(await marker.count(), 0);
      const pendingPause = await button("Pause").isVisible();

      phase = "one matched LiDAR catch-up after releasing the old null body";
      playbackLidar.release();
      try {
        await page.waitForFunction(
          (tag) => window.readSavedLidar?.()?.[0] === tag,
          nextTag,
          { timeout: 8000 },
        );
      } catch (error) {
        console.error({
          reads: playbackLidar.reads,
          cached: await page.evaluate(() => window.readSavedLidar?.()),
          playback: (await frame()).playback,
        });
        throw new Error(
          "LiDAR catch-up did not reach the announced revision after the held body",
          { cause: error },
        );
      }
      assert.deepEqual(playbackLidar.reads, [
        { etag: initial.etag, bodySent: true },
        { etag: nextTag, bodySent: true },
      ]);
      await page.waitForFunction(
        () => !window.readReviewFrame().playback.playing,
      );
      const frozen = (await frame()).playback;
      assert.equal(
        pendingPause,
        true,
        "admitted playback must be pausable while waiting",
      );
      assert.equal(frozen.playing, false);
      assert.equal(frozen.elapsed, pending.elapsed);
      await absent("matched confirmed emptiness");
      const [opened] = await Promise.all([
        page.waitForResponse(
          (response) => response.url().endsWith(commentThread) && response.ok(),
        ),
        press(marker),
      ]);
      assert.ok(
        (await opened.json()).messages.some(({ text }) => text === comment),
      );
      await press(button("Close comment"));
      const observations = await page.evaluate(
        () => window.observeLidarCatchup,
      );
      assert.ok(
        observations.findIndex(
          ([kind, value]) => kind === "reading" && value === initial.etag,
        ) <
          observations.findIndex(
            ([kind, value]) =>
              kind === "revision" && value === removed.revision,
          ),
      );
      const recoveryReads = playbackLidar.reads.slice();
      phase = "explicit playback after authorized track re-add";
      const { kind, keys } = initial.data.timeline.depth_of_field;
      await patch({
        depth_of_field: {
          kind,
          keys: keys.map(({ id, time_seconds, bokeh_scale }) => ({
            id,
            time_seconds,
            bokeh_scale,
          })),
        },
      });
      await present();
      assert.deepEqual((await frame()).playback, frozen);
      await press(button("Play"));
      await page.waitForFunction(
        (elapsed) => window.readReviewFrame().playback.elapsed > elapsed,
        frozen.elapsed,
      );
      assert.equal(
        await page.evaluate(() => window.lidarCatchupDocument),
        true,
      );
      assert.deepEqual(writes, []);
      assert.deepEqual(errors, []);
      console.log(
        `CP497_LIDAR_CATCHUP=${JSON.stringify({ observations, recoveryReads, pendingPause, frozen, commentOpened: true, explicitResume: true, browserWrites: writes.length })}`,
      );
      return;
    }
    await absent("duration-only project");
    await page.evaluate(() => {
      window.playbackOnlyDocument = true;
    });

    phase = "compact and expanded route-independent tracks";
    const target = await fetch(`${backend}${root}/scene-objects`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "If-Match": (await read()).etag,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ primitive: '{"type":"cube"}' }),
    });
    assert.equal(target.status, 201);
    const { id: visibilityTarget } = await target.json();
    const expandedToggle = button("Collapse timeline");
    const expandToggle = button("Expand timeline");
    const lane = panel.getByRole("region", { name: "Visibility track" });
    const hide = lane.getByRole("button", { name: "Visibility: Hide at 2 s" });
    const nearby = lane.getByRole("button", {
      name: "Visibility: Show at 2.05 s",
    });
    const show = lane.getByRole("button", { name: "Visibility: Show at 10 s" });
    const visibilityTrack = {
      property: "visible",
      target: { kind: "placement", id: visibilityTarget },
      keys: [
        { id: "hide", time_seconds: 2, value: false },
        { id: "show", time_seconds: 10, value: true },
      ],
    };
    const visibility = await patch({
      duration_seconds: 30,
      visibility_tracks: [visibilityTrack],
    });
    assert.deepEqual(visibility.position_segments, []);
    await present();
    assert.equal(await show.count(), 0);
    assert.equal(await hide.count(), 0);
    assert.equal(await lane.count(), 0);
    assert.equal(await button("Restart").count(), 0);
    assert.equal(await expandToggle.getAttribute("aria-expanded"), "false");
    const compact = await layoutState();
    await press(expandToggle);
    assert.equal(await expandedToggle.getAttribute("aria-expanded"), "true");
    await page.waitForFunction((previous) => {
      const style = getComputedStyle(
        document.querySelector("[data-project-scene]"),
      );
      return (
        parseFloat(style.getPropertyValue("--project-bottom-overlay")) >
        previous
      );
    }, parseFloat(compact.overlay));
    assert.notEqual((await layoutState()).inset, compact.inset);
    assert.equal(await button("Restart").count(), 0);
    assert.ok(!(await panel.innerText()).includes(visibilityTarget));
    const rail = await railLine(lane);
    const range = await scrub.boundingBox();
    assert.ok(rail.width > 0);
    assert.ok(rail.height < 1);
    assert.ok(Math.abs(rail.x - range.x - 12) < 1);
    assert.ok(Math.abs(rail.width - (range.width - 24)) < 1);
    assert.ok(
      Math.abs((await center(hide)).x - (rail.x + rail.width / 15)) < 1,
    );
    const showCenter = await center(show);
    assert.ok(Math.abs(showCenter.x - (rail.x + rail.width / 3)) < 1);
    const heightBefore = (await lane.boundingBox()).height;
    if (!mobile) await hide.focus();
    await patch({
      visibility_tracks: [
        {
          ...visibilityTrack,
          keys: [
            visibilityTrack.keys[0],
            { id: "nearby", time_seconds: 2.05, value: true },
            visibilityTrack.keys[1],
          ],
        },
      ],
    });
    await nearby.waitFor();
    assert.equal((await lane.boundingBox()).height, heightBefore);
    assert.deepEqual(await center(show), showCenter);
    if (!mobile) {
      assert.equal(
        await isFocused(hide),
        true,
        "moving the focused key must not blur it",
      );
      await page.keyboard.press("Tab");
      assert.equal(await isFocused(nearby), true, "Tab follows elapsed order");
      await page.keyboard.press("Space");
      assert.equal((await frame()).playback.elapsed, 2.05);
      assert.equal(await isFocused(nearby), true);
    }
    await verifyNearbyKeys(lane, hide, nearby, 30);
    if (!mobile) {
      await show.press("Enter");
      assert.equal((await frame()).playback.elapsed, 10);
      await hide.focus();
      await page.keyboard.press("Space");
      assert.equal((await frame()).playback.elapsed, 2);
      assert.equal(await isFocused(hide), true);
    }
    await press(button("Play"));
    await page.waitForFunction(
      () => window.readReviewFrame().playback.elapsed > 2,
    );
    const running = (await frame()).playback.elapsed;
    await press(expandedToggle);
    await page.waitForFunction((expected) => {
      const style = getComputedStyle(
        document.querySelector("[data-project-scene]"),
      );
      return (
        style.getPropertyValue("--project-bottom-overlay").trim() === expected
      );
    }, compact.overlay);
    assert.deepEqual(await layoutState(), compact);
    assert.equal(await hide.count(), 0);
    assert.equal(await show.count(), 0);
    assert.equal(await lane.count(), 0);
    await page.waitForFunction((previous) => {
      const { playback, cameraMode } = window.readReviewFrame();
      return (
        playback.playing &&
        playback.elapsed > previous &&
        cameraMode === "orbit"
      );
    }, running);
    await press(button("Pause"));
    await patch({ visibility_tracks: [] });
    await change(
      "DELETE",
      `/scene-objects/${visibilityTarget}`,
      undefined,
      204,
    );
    await absent("visibility track removed");

    const emptyDof = { kind: "depth_of_field", keys: [] };
    phase = "route-independent depth of field";
    await patch({ depth_of_field: emptyDof });
    await present();
    const focus = {
      ...emptyDof,
      keys: [
        {
          id: "focus",
          time_seconds: 2,
          bokeh_scale: 8,
          focus: { kind: "scene_point", scene_point_id: focusId },
        },
        { id: "nearby-focus", time_seconds: 2.05, bokeh_scale: 9 },
      ],
    };
    const keyed = await patch({ duration_seconds: 8, depth_of_field: focus });
    assert.deepEqual(keyed.position_segments, []);
    assert.equal(keyed.timeline.camera_progress, null);
    assert.equal(keyed.timeline.depth_of_field.keys[0].bokeh_scale, 8);
    assert.equal(await scrub.getAttribute("max"), "8");
    await press(expandToggle);
    const dof = panel.getByRole("region", { name: "Depth of field track" });
    await dof
      .getByRole("button", {
        name: "Depth of field: Bokeh 8 at 2 s · Scene point",
      })
      .waitFor();
    const retired = await change(
      "DELETE",
      `/scene-points/${focusId}`,
      undefined,
      204,
    );
    assert.deepEqual(
      retired.timeline.depth_of_field.keys[0].focus,
      focus.keys[0].focus,
    );
    assert.equal(
      retired.timeline.depth_of_field.keys[0].focus_position ?? null,
      null,
    );
    const key = dof.getByRole("button", {
      name: "Depth of field: Bokeh 8 at 2 s · Missing target · center fallback",
    });
    await verifyNearbyKeys(
      dof,
      key,
      dof.getByRole("button", {
        name: "Depth of field: Bokeh 9 at 2.05 s · Center-weighted",
      }),
      8,
    );
    await seek(4);
    await press(button("Play"));
    await page.waitForFunction(
      () => window.readReviewFrame().playback.elapsed > 4,
    );
    await press(button("Pause"));
    await page.waitForFunction(
      () => !window.readReviewFrame().playback.playing,
    );
    assert.ok((await frame()).playback.elapsed > 4);
    assert.equal(await button("Restart").count(), 0);
    await seek(0);
    phase = "retire the last track while playing in orbit";
    const longClock = await patch({ duration_seconds: 120 });
    assert.deepEqual(longClock.position_segments, []);
    assert.deepEqual(longClock.camera_track.depth_of_field_keyframes, []);
    const marker = button(`Open comment: ${comment}`);
    await marker.waitFor();
    await seek(40);
    await press(button("Play"));
    await page.waitForFunction(() => {
      const { cameraMode, playback } = window.readReviewFrame();
      return (
        cameraMode === "orbit" && playback.playing && playback.elapsed > 40
      );
    });
    await marker.waitFor({ state: "visible" });
    const removedFocus = await patch({ depth_of_field: "legacy" });
    assert.equal(removedFocus.timeline.depth_of_field, "legacy");
    await page.waitForFunction((tag) => {
      const current = window.readSavedLidar?.();
      return current?.[0] === tag && current[1] === null;
    }, `"${removedFocus.revision}"`);
    await panel.waitFor({ state: "detached" });
    await absent("last non-camera track removed");
    const frozen = (await frame()).playback;
    assert.equal(
      frozen.playing,
      false,
      "confirmed empty timeline must stop active playback",
    );
    assert.ok(frozen.elapsed > 40 && frozen.elapsed < 120);
    const [opened] = await Promise.all([
      page.waitForResponse(
        (response) => response.url().endsWith(commentThread) && response.ok(),
      ),
      press(marker),
    ]);
    assert.ok(
      (await opened.json()).messages.some(({ text }) => text === comment),
    );
    const close = button(mobile ? "Close" : "Close comment");
    await close.waitFor();
    await press(close);
    assert.deepEqual((await frame()).playback, frozen);

    await patch({
      depth_of_field: {
        ...emptyDof,
        keys: [{ id: "focus", time_seconds: 2, bokeh_scale: 8 }],
      },
    });
    await present();
    await marker.waitFor();
    assert.deepEqual((await frame()).playback, frozen, "re-add must stay idle");
    await press(button("Play"));
    await page.waitForFunction((elapsed) => {
      const { playback } = window.readReviewFrame();
      return playback.playing && playback.elapsed > elapsed;
    }, frozen.elapsed);
    await press(button("Pause"));
    await patch({ duration_seconds: 8, depth_of_field: "legacy" });

    phase = "route-independent orientation";
    await patch({
      orientation: {
        kind: "camera_orientation",
        keys: [
          {
            id: "neutral",
            time_seconds: 0,
            orientation: { yaw_deg: 0 },
            interpolation_to_next: "linear",
          },
          { id: "turn", time_seconds: 6, orientation: { yaw_deg: 60 } },
        ],
      },
    });
    await press(button("View from trajectory camera"));
    await seek(1);
    const early = (await frame()).camera;
    await seek(4);
    const late = (await frame()).camera;
    assert.deepEqual(late.slice(0, 3), early.slice(0, 3));
    assert.ok(Math.abs(angle(late, early) - Math.PI / 6) < 1e-6);
    await seek(1);
    assert.deepEqual((await frame()).camera, early);
    await press(button("Return to orbit camera"));
    await patch({ orientation: "legacy" });
    await absent("last camera rotation track removed, no route");

    phase = "route-independent LiDAR";
    await change("PATCH", "/camera/lidar", {
      horizontal_resolution: 24,
      vertical_resolution: 8,
    });
    await present();
    await press(expandToggle);
    const lidar = button("LiDAR present from start");
    await lidar.waitFor();
    if (!mobile) {
      await lidar.click({ button: "right" });
      await lidar.press("Delete");
      assert.equal(
        await page.getByRole("menuitem", { name: /remove|delete/i }).count(),
        0,
      );
      await lidar.press("Escape");
    }
    await change("DELETE", "/camera/lidar", undefined, 204);
    await panel.waitFor({ state: "detached" });
    await absent("last legacy non-camera track removed");

    phase = "route geometry is not motion";
    const routed = await change(
      "POST",
      "/segments/spline",
      { anchor_ids: anchorIds },
      201,
    );
    assert.ok(routed.total_length > 0);
    await absent("authored clock with route and explicit no motion");
    phase = "legacy aim basis survives disabled and removed progress";
    await change("PATCH", "/camera/orientation", { yaw_deg: 30 });
    const motion = {
      kind: "camera_progress",
      keys: [
        {
          id: "quarter",
          time_seconds: 2,
          progress: 0.25,
          interpolation_to_next: "hold",
        },
        { id: "three-quarters", time_seconds: 4, progress: 0.75 },
      ],
    };
    await patch({ camera_progress: motion });
    await present();
    await press(expandToggle);
    await panel.getByRole("heading", { name: "Camera progress" }).waitFor();
    const manual = (await frame()).camera;
    await press(button("View from trajectory camera"));
    await seek(3.2);
    const legacy = (await frame()).camera;
    assert.ok(Math.abs(legacy[2] - 3) < 0.05);
    assert.ok(Math.abs(legacy[4] - Math.sin(Math.PI / 12)) < 1e-10);
    await seek(5.5);
    assert.ok((await frame()).camera[2] < 0);
    await seek(3.2);
    assert.deepEqual((await frame()).camera, legacy);
    const disabled = await patch({
      camera_progress: { ...motion, enabled: false },
    });
    assert.equal(disabled.timeline.camera_progress.keys.length, 2);
    await present();
    await panel.getByText("Disabled", { exact: true }).waitFor();
    await seek(5.5);
    assert.deepEqual((await frame()).camera, legacy);
    const orientation = {
      kind: "camera_orientation",
      keys: [
        { id: "same", time_seconds: 2, orientation: { yaw_deg: 30 } },
        { id: "turn", time_seconds: 6, orientation: { yaw_deg: 65 } },
      ],
    };
    const removed = await patch({ camera_progress: null, orientation });
    assert.deepEqual(removed.position_segments, routed.position_segments);
    await seek(2);
    assert.deepEqual((await frame()).camera, legacy);
    await seek(6);
    const rotated = (await frame()).camera;
    assert.deepEqual(rotated.slice(0, 3), legacy.slice(0, 3));
    assert.ok(Math.abs(angle(legacy, rotated) - (35 * Math.PI) / 180) < 1e-6);
    await seek(2);
    assert.deepEqual((await frame()).camera, legacy);
    await press(button("Return to orbit camera"));
    await page.waitForFunction(
      (pose) =>
        JSON.stringify(window.readReviewFrame().camera) ===
        JSON.stringify(pose),
      manual,
    );
    await patch({ orientation: "legacy", camera_progress: "legacy" });
    await present();
    await change("PATCH", "/camera/orientation", { yaw_deg: 0 });
    phase = "retire the last track with the saved route selected";
    // Frame the interior of the saved spline, away from either anchor.
    await page.evaluate(async () => {
      await window.editor.ready();
      window.editor.setCamera({
        ...window.editor.getCamera(),
        position: [8, 6, 12],
        target: [0, 0, 1],
      });
      await window.editor.waitForFrame();
    });
    const hit = await page.evaluate(() => window.placementSample([0, 0, 1]));
    assert.equal(hit.onCanvas, true);
    assert.equal(await page.evaluate(() => window.readReviewChatMessage()), "");
    if (mobile) await page.touchscreen.tap(hit.x, hit.y);
    else await page.mouse.click(hit.x, hit.y);
    assert.equal(
      await page.evaluate(() => window.readReviewChatMessage()),
      "@Trajectory ",
      "Native pick must select the saved route before last-track removal",
    );
    assert.equal(await expandedToggle.getAttribute("aria-expanded"), "true");
    const lastRemoved = await patch({ camera_progress: null });
    assert.deepEqual(lastRemoved.position_segments, routed.position_segments);
    await panel.waitFor({ state: "detached" });
    await absent("last track removed with route selected and panel expanded");
    phase = "shared elapsed axis for implicit, legacy and seconds tracks";
    await verifySharedAxis();
    assert.equal(await page.evaluate(() => window.playbackOnlyDocument), true);
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
    console.log(
      `CP497 playback-only ${layout}: ${JSON.stringify({ noRoute: true, routeNegative: true, zeroInset: true, playback: true, liveRefresh: true, stoppedOnLastTrack: true, commentOpened: true, resumedOnlyOnPlay: true, frozenElapsed: frozen.elapsed, browserWrites: writes.length })}`,
    );
  } catch (error) {
    console.error({ phase, pageErrors: errors });
    throw error;
  } finally {
    playbackLidar?.release();
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.close();
  }
}
