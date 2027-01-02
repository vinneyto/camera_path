import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function verifyTimelineReview({ browser, origin, token, config }) {
  const {
    project,
    backend,
    title,
    applyPath,
    etag,
    capture,
    lanes,
    guest,
    lidarSuccessor,
  } = config;
  const viewport = { width: 1100, height: 760 };
  const page = await browser.newPage({
    viewport,
    deviceScaleFactor: 1,
    serviceWorkers: "block",
    ...(lidarSuccessor && { reducedMotion: "reduce" }),
  });
  page.setDefaultTimeout(18000);
  const root = `/api/v1/projects/${project}`;
  const auth = { Authorization: `Bearer ${token}` };
  const writes = [];
  const reads = new Map();
  const errors = [];
  const frames = {};
  let allowApply = false;
  const discoveryPath = `${root}/comment-scene-diffs`;
  const lidarPath = `${root}/camera/lidar`;
  const sessionPath = "/api/v1/auth/session";
  const discoveryGate = Promise.withResolvers();
  const lidarGate = Promise.withResolvers();
  const lidarFetched = Promise.withResolvers();
  const sessionGate = Promise.withResolvers();
  const sessionFetched = Promise.withResolvers();
  let nextTag;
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
    if (lidarSuccessor && allowApply && path === discoveryPath)
      await discoveryGate.promise;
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
    if (path === lidarPath && nextTag && response.headers().etag === nextTag) {
      lidarFetched.resolve(await response.json());
      await lidarGate.promise;
    }
    // Exercise public-to-authenticated startup in both authenticated cases.
    // Subsequent session reads (including reload) pass the resolved gate.
    if (!guest && path === sessionPath) {
      sessionFetched.resolve(response.status());
      await sessionGate.promise;
    }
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

  async function raceSuccessor(canvas) {
    function canvasColor() {
      return canvas.evaluate((element) => element.style.backgroundColor);
    }
    const expectedColor = await page.evaluate((color) => {
      const element = document.createElement("div");
      element.style.backgroundColor = color;
      return element.style.backgroundColor;
    }, config.background);
    assert.ok(expectedColor);
    assert.equal(
      await canvasColor(),
      expectedColor,
      "After viewport background",
    );
    // Apply from Before: the held renderer has the old, nonempty sensor.
    await button("Before").click();
    await pressed("Before").waitFor();
    await checkLanes("before");
    await page.waitForFunction(
      () => window.readLidarDraws().at(-1)?.sensors[0]?.shader?.size[0] === 12,
    );
    assert.equal(await canvasColor(), "", "Before viewport background");
    allowApply = true;
    await apply.click();
    const appliedNotice = page.getByText("Scene proposal applied.", {
      exact: true,
    });
    await appliedNotice.waitFor();
    // The notification covers the canvas and can expire between the two screenshots.
    await appliedNotice
      .locator("..")
      .getByRole("button", { name: "Dismiss" })
      .click();
    await appliedNotice.waitFor({ state: "hidden" });
    const applied = await fetch(`${backend}${lidarPath}`, { headers: auth });
    assert.equal(applied.headers.get("ETag"), '"14"');
    assert.deepEqual(await applied.json(), { lidar_keyframe: null });
    const metadata = await fetch(`${backend}${root}`, { headers: auth });
    assert.equal(metadata.headers.get("ETag"), applied.headers.get("ETag"));
    assert.equal(
      (await metadata.json()).viewport_appearance.background.dark,
      config.background,
    );
    await page.waitForFunction(
      () => window.readLidarDraws().at(-1)?.kind === "held",
    );
    await page.evaluate(() => window.setSubmissionLoop("never"));
    const snapshot = () =>
      page.evaluate(() => ({
        count: window.readLidarDraws().length,
        draw: window.readLidarDraws().at(-1),
        sequence: window.readSubmissionWitness().sequence,
        view: window.readReviewFrame().viewMatrix,
      }));
    const held = await snapshot();
    assert.equal(held.draw.revision, 13);
    assert.equal(held.draw.sensors[0].shader.size[0], 12);
    assert.ok(held.sequence > 0);

    const secondEditor = process.env.CP_REVIEW_CONCURRENT_EDITOR_TOKEN;
    assert.ok(secondEditor && secondEditor !== token);
    const settings = {
      horizontal_resolution: 24,
      vertical_resolution: 8,
      vertical_fov_deg: 42,
    };
    nextTag = '"15"';
    const readded = await fetch(`${backend}${lidarPath}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${secondEditor}`,
        "If-Match": '"14"',
        "Content-Type": "application/json",
      },
      body: JSON.stringify(settings),
    });
    assert.equal(readded.status, 200);
    assert.equal(readded.headers.get("ETag"), nextTag);
    const keyframe = (await readded.json()).lidar_keyframe;
    assert.ok(keyframe.id && keyframe.id !== lanes.before.lidar[0]);
    for (const [key, value] of Object.entries(settings))
      assert.equal(keyframe[key], value);

    await page.evaluate(() => {
      void window.refreshReviewLidar();
    });
    const discovery = page.waitForResponse(
      (response) => new URL(response.url()).pathname === discoveryPath,
    );
    discoveryGate.resolve();
    await page.evaluate(() =>
      Promise.all([
        window.refreshReviewCanonical(),
        window.refreshReviewTrajectory(),
        window.refreshReviewAnchors(),
      ]),
    );
    const discovered = await (await discovery).json();
    assert.equal(discovered.scene_revision, 15);
    assert.deepEqual(
      discovered.proposals.map(({ pin_id }) => pin_id),
      [config.otherPin],
    );
    await page.waitForFunction(() => window.readReviewFrame().successorStaged);
    assert.deepEqual((await lidarFetched.promise).lidar_keyframe, keyframe);

    // A held frame can still draw normally. Step it to give an erroneously
    // admitted candidate a chance to take over, then freeze the visible frame.
    await page.evaluate(() => window.stepSubmissionFrame());
    await page.evaluate(() => new Promise(requestAnimationFrame));
    const waiting = await snapshot();
    assert.equal(waiting.draw.kind, "held");
    assert.deepEqual(waiting.draw, held.draw);
    assert.deepEqual(waiting.view, held.view);
    const heldPixels = await canvas.screenshot({ animations: "disabled" });
    const provisional = await page.evaluate(() => {
      if (!window.readReviewFrame().committedSuccessor) return false;
      window.stepSubmissionFrame();
      return true;
    });
    // Record native outcomes even on a regression, before the held GET is released.
    const blocked = await snapshot();
    const savedLidar = await page.evaluate(() => window.readSavedLidar());
    console.log(
      JSON.stringify({ held, waiting, blocked, provisional, savedLidar }),
    );
    assert.deepEqual(savedLidar, ['"14"', null]);
    assert.deepEqual(
      blocked,
      waiting,
      "no successor submission or serial advance while LiDAR is held",
    );
    assert.equal(provisional, false);
    assert.equal((await frame()).held, true);
    assert.equal((await frame()).applyEnabled, false);
    assert.equal(await canvasColor(), "", "held Before viewport background");
    assert.ok(
      heldPixels.equals(await canvas.screenshot({ animations: "disabled" })),
      "the last completed held frame stays visible",
    );

    const matching = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === lidarPath &&
        response.headers().etag === nextTag,
    );
    lidarGate.resolve();
    assert.deepEqual((await (await matching).json()).lidar_keyframe, keyframe);
    await page.waitForFunction(() => {
      if (window.readReviewFrame().committedSuccessor) return true;
      window.stepSubmissionFrame();
      return false;
    });
    await page.evaluate(() => window.stepSubmissionFrame());
    const successor = await snapshot();
    assert.equal(
      await canvasColor(),
      expectedColor,
      "paired successor background",
    );
    assert.deepEqual(
      successor.draw,
      await page.evaluate(() =>
        window.readLidarDraws().find(({ kind }) => kind === "successor"),
      ),
    );
    console.log(JSON.stringify({ successor }));
    const { sensors, ...draw } = successor.draw;
    assert.deepEqual(draw, {
      kind: "successor",
      held: true, // Native draw, before the after-render acknowledgment.
      revision: 15,
      keyframe,
    });
    assert.deepEqual(
      sensors.map(({ bins }) => bins),
      [192],
    );
    assert.ok(successor.sequence > waiting.sequence);
    await page.waitForFunction(() => !window.readReviewFrame().held);
    // The configured adapter is in the authoritative draw; its first GPU
    // range capture can complete asynchronously. Witness the live shader too.
    await page.waitForFunction(() => {
      if (window.readLidarDraws().at(-1)?.sensors[0]?.shader) return true;
      window.stepSubmissionFrame();
      return false;
    });
    const live = (await snapshot()).draw;
    assert.equal(live.revision, 15);
    assert.deepEqual(live.sensors, [
      { bins: 192, shader: { size: [24, 8], fov: (42 * Math.PI) / 180 } },
    ]);
    await savedAnchor.waitFor();
    assert.equal((await frame()).x, config.independentX);
    return {
      held,
      waiting,
      blocked,
      successor,
      live,
      background: await canvasColor(),
      acknowledged: true,
    };
  }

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
  function waitForOrbitMount(role) {
    return page.waitForFunction(
      ({ project, role }) => {
        const mount = window.timelineOrbitMount;
        if (mount?.project !== project || !mount.isMounted()) return false;
        const rendererCurrent = mount.captureRenderer();
        const editor = window.editor;
        if (!rendererCurrent || editor?.projectId !== project) return false;
        const status = editor.getStatus();
        const session = window.readReviewSession();
        if (
          status.renderer !== "webgl" ||
          status.state !== "ready" ||
          status.canEdit !== (role === "editor") ||
          !(role === "editor"
            ? session?.session_id
            : role === "guest"
              ? session === null
              : session === undefined)
        )
          return false;
        return {
          mount,
          editor,
          rendererCurrent,
          current: () =>
            window.timelineOrbitMount === mount &&
            mount.isMounted() &&
            rendererCurrent() &&
            window.editor === editor,
        };
      },
      { project, role },
      { timeout: 45000 },
    );
  }
  async function frameOrbit() {
    // An initial public frame may predate authenticated bootstrap. Do not
    // acquire its editor handle or switch handles partway through framing.
    const lease = await waitForOrbitMount(guest ? "guest" : "editor");
    try {
      return await lease.evaluate(async ({ current, editor, mount }) => {
        if (!current()) throw new Error("Timeline Orbit mount was retired.");
        const before = mount.frameSequence();
        editor.setCamera({
          ...editor.getCamera(),
          position: [0, 7, 17],
          target: [0, 1, 0],
        });
        const frame = await editor.waitForFrame();
        if (
          !current() ||
          frame.renderer !== "webgl" ||
          !(frame.sequence > before)
        )
          throw new Error(
            "Timeline Orbit did not present a fresh frame on the same mount.",
          );
        return { before, after: frame.sequence };
      });
    } finally {
      await lease.dispose();
    }
  }
  async function verifyStartupHandleRetirement() {
    const stale = await waitForOrbitMount("starting");
    try {
      assert.equal(await sessionFetched.promise, 200);
      await page.evaluate(() => window.setSubmissionLoop("never"));
      // Drain any draw already scheduled before the fixture paused submission.
      await page.waitForFunction(
        ({ mount }) => mount.isSubmissionIdle(),
        stale,
      );
      await stale.evaluate((lease) => {
        if (!lease.current())
          throw new Error(
            "Startup Orbit mount was retired before session release.",
          );
        lease.pending = lease.editor.waitForFrame().then(
          () => null,
          (error) => error.message,
        );
      });
      sessionGate.resolve();
      const retirement = await stale.evaluate(
        async ({ mount, editor, rendererCurrent, pending }) => ({
          rejected: await pending,
          sameMount: window.timelineOrbitMount === mount && mount.isMounted(),
          changedHandle: !!window.editor && window.editor !== editor,
          retiredRendererGeneration: !rendererCurrent(),
          confirmedSession: !!window.readReviewSession()?.session_id,
        }),
      );
      assert.deepEqual(retirement, {
        rejected: "This editor handle is no longer active.",
        sameMount: true,
        changedHandle: true,
        retiredRendererGeneration: true,
        confirmedSession: true,
      });
      assert.deepEqual(writes, [], "Startup must not write");
      return retirement;
    } finally {
      await stale.dispose();
      await page.evaluate(() => window.setSubmissionLoop("demand"));
    }
  }
  async function selectRoute({ preview }) {
    await page.waitForFunction((x) => {
      const f = window.readReviewFrame?.();
      return (
        f?.backend === "webgl" &&
        f.ids.includes("trajectory") &&
        Math.abs(f.x - x) < 1e-6
      );
    }, config.independentX);
    if (preview) {
      assert.equal((await frame()).selectedTrajectory, false);
    } else {
      await page.waitForFunction(
        () => window.readReviewSession?.()?.session_id,
      );
      assert.equal(
        await page.evaluate(() => window.readReviewChatMessage()),
        "",
      );
    }
    const hit = await page.evaluate(() => window.placementSample([1, 1, 0]));
    assert.equal(hit.onCanvas, true);
    await page.mouse.click(hit.x, hit.y);
    if (preview) {
      await page.waitForFunction(
        () => window.readReviewFrame().selectedTrajectory === true,
      );
    } else {
      // The named reference is appended by ordinary saved-object selection.
      assert.equal(
        await page.evaluate(() => window.readReviewChatMessage()),
        "@Trajectory ",
      );
    }
    assert.equal(
      await button("Expand timeline").getAttribute("aria-expanded"),
      "false",
      "Selecting the route does not expand the timeline",
    );
  }
  async function verifyScrub(side) {
    // Chromium canonicalizes high precision range strings; Playwright fill
    // requires an exact string round trip to the input's value.
    const time = await page.evaluate(() =>
      window.secondsAtReviewRouteProgress(0.75),
    );
    const beforeSeek = (await frame()).drawFrame;
    await scrub.fill(String(Number(time.toFixed(9))));
    const direction = side === "before" ? [-1, 0, 0] : [0, 0, -1];
    await page.waitForFunction(
      ({ direction, beforeSeek }) => {
        const f = window.readReviewFrame?.();
        return (
          f?.cameraMode === "trajectory" &&
          f.drawFrame > beforeSeek &&
          Math.abs(f.playback.pathPosition - 0.75) < 1e-6 &&
          f.camera
            .slice(0, 3)
            .every((v, i) => Math.abs(v - [1.5, 1, 0][i]) < 0.03) &&
          f.forward.every((v, i) => Math.abs(v - direction[i]) < 0.02)
        );
      },
      { direction, beforeSeek },
    );
    if (side !== "reloaded") await captureFrame(`${side}-camera`);
    // The expanded track panel scrubs by one percent of elapsed duration.
    const expected =
      (await frame()).playback.elapsed -
      Number(await scrub.getAttribute("max")) / 100;
    const beforeArrow = (await frame()).drawFrame;
    await stack.press("ArrowLeft");
    await page.waitForFunction(
      ({ elapsed, beforeArrow }) => {
        const f = window.readReviewFrame?.();
        return (
          f.playback.elapsed === elapsed &&
          f.drawFrame > beforeArrow &&
          f.playback.pathPosition < 0.75 &&
          f.camera[0] < 1.5
        );
      },
      { elapsed: expected, beforeArrow },
    );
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
      ...(lidarSuccessor && {
        lidarSuccessor: "1",
        submission: "1",
        handoff: "1",
      }),
    });
    await page.goto(
      `${origin}/scripts/scene-review-fixture/http.html?${params}`,
      { waitUntil: "commit" },
    );
    if (lidarSuccessor) {
      frames.startupRetirement = await verifyStartupHandleRetirement();
      frames.startupOrbit = await frameOrbit();
    } else if (!guest) {
      // The normal editor case also starts before auth confirmation. Use the
      // mount lease to verify retirement without changing the submission loop.
      const stale = await waitForOrbitMount("starting");
      try {
        assert.equal(await sessionFetched.promise, 200);
        sessionGate.resolve();
        await frameOrbit();
        await assert.rejects(
          stale.evaluate(({ editor }) => editor.getStatus()),
          /This editor handle is no longer active\./,
        );
      } finally {
        await stale.dispose();
      }
    } else {
      await frameOrbit();
    }
    await button(`Open comment: ${title}`).click({ timeout: 45000 });
    await pressed("After").waitFor();
    await selectRoute({ preview: true });
    await button("Expand timeline").click();
    assert.equal((await frame()).selectedTrajectory, true);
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
    const beforePlay = (await frame()).drawFrame;
    await button("Play").click();
    await page.waitForFunction((beforePlay) => {
      const f = window.readReviewFrame?.();
      return (
        f?.playback.playing &&
        f.drawFrame > beforePlay &&
        f.playback.pathPosition > 0.78 &&
        f.camera[0] > 1.65
      );
    }, beforePlay);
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
      if (lidarSuccessor) {
        // The explicit startup/playback probe used demand rendering. Resume
        // the normal Canvas loop before waiting for asynchronous LiDAR draws.
        await page.evaluate(() => window.setSubmissionLoop("restore"));
        frames.lidarSuccessor = await raceSuccessor(originalCanvas);
      } else {
        allowApply = true;
        await apply.click();
        await page
          .getByText("Scene proposal applied.", { exact: true })
          .waitFor();
        await page.waitForFunction(() => !window.readReviewFrame?.().held);
      }
      await savedAnchor.waitFor();
      assert.equal(await savedAnchor.count(), 1);
      assert.deepEqual(writes, [
        {
          method: "POST",
          path: applyPath,
          etag,
          body: { revision: 1, proposal_id: config.proposalId },
          status: 200,
        },
      ]);
      if (!lidarSuccessor) {
        await page.reload({ waitUntil: "commit" });
        await page.waitForFunction(() =>
          window.readReviewFrame?.().ids.includes("trajectory"),
        );
        await frameOrbit();
        await savedAnchor.waitFor();
        await selectRoute({ preview: false });
        await button("Expand timeline").click();
        await checkLanes("after");
        assert.equal(
          await page.getByText("Read-only comparison", { exact: true }).count(),
          0,
        );
        await button("View from trajectory camera").click();
        await verifyScrub("reloaded");
        frames.reloaded = await frame();
      }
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
    sessionGate.resolve();
    discoveryGate.resolve();
    lidarGate.resolve();
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.close();
  }
}
