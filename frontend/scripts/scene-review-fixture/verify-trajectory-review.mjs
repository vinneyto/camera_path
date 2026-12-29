import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";

export async function verifyTrajectoryReview({
  browser,
  origin,
  renderer,
  token,
  config,
  releaseSubmissionBody,
}) {
  const {
    project,
    backend,
    title,
    pin,
    applyPath,
    etag,
    trajectoryCase,
    independent,
    independentX,
    heldAnchor,
    capture,
    layout,
    nextProject,
  } = config;
  const reviewedPayload = { proposal_id: config.proposalId, revision: 1 };
  const holdDraftRoute = trajectoryCase === "draft-held";
  const saved = trajectoryCase !== "empty" && !holdDraftRoute;
  const stale = trajectoryCase === "stale";
  const split = trajectoryCase === "split";
  const mixedSubmission = trajectoryCase === "submission-mixed";
  const mixed = trajectoryCase === "mixed" || mixedSubmission;
  const superseded =
    (trajectoryCase === "superseded" || trajectoryCase === "mixed") && !capture;
  const submission = trajectoryCase.startsWith("submission");
  const activeRenderer = submission ? renderer : "webgl";
  const pipelineLag = trajectoryCase === "pipeline-lag";
  const mobile = layout === "mobile";
  const label = mobile ? `touch-${trajectoryCase}` : trajectoryCase;
  const viewport = mobile
    ? { width: 393, height: 852 }
    : { width: 1100, height: 680 };
  const page = await browser.newPage({
    viewport,
    isMobile: mobile,
    hasTouch: mobile,
    deviceScaleFactor: 1,
    serviceWorkers: "block",
    ...(submission && { reducedMotion: "reduce" }),
  });
  page.setDefaultTimeout(20000);
  const auth = { Authorization: `Bearer ${token}` };
  const writes = [];
  const reads = new Map();
  const errors = [];
  const pending = new Set();
  let allowApply = false;
  let draining = false;
  const applyResponse = Promise.withResolvers();
  const applyAcknowledgment = Promise.withResolvers();
  const projectPath = `/api/v1/projects/${project}`;
  const routeId = "trajectory";
  const discoveryPath = projectPath + "/comment-scene-diffs";
  let appliedTag;
  let projectReadBarrier;
  const heldGets = new Map();
  function holdGet(path, { failure = false, etag } = {}) {
    const hold = {
      arrived: Promise.withResolvers(),
      release: Promise.withResolvers(),
      failure,
      etag,
      finish() {
        heldGets.delete(path);
        hold.release.resolve();
      },
    };
    heldGets.set(path, hold);
    return hold;
  }
  async function advance(tag, name) {
    const changed = await fetch(`${backend}${projectPath}`, {
      method: "PATCH",
      headers: { ...auth, "If-Match": tag, "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    assert.equal(changed.status, 200);
    return changed.headers.get("etag");
  }
  page.on("pageerror", (error) => errors.push(error.message));
  async function proxy(route) {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort("blockedbyclient");
    if (!url.pathname.startsWith("/api/v1/")) return route.continue();
    if (draining) return route.abort();
    const method = request.method();
    const path = url.pathname;
    if (
      submission &&
      method === "GET" &&
      path === `${projectPath}/scene-objects` &&
      url.search === "?submission=1"
    )
      return route.continue();
    if (method === "GET" && path.startsWith(projectPath) && projectReadBarrier)
      await projectReadBarrier.promise;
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
      const hold = heldGets.get(path);
      if (hold) {
        const tag =
          path === discoveryPath
            ? `"${(await response.json()).scene_revision}"`
            : response.headers().etag;
        if (!hold.etag || hold.etag === tag) {
          hold.arrived.resolve(tag);
          await hold.release.promise;
          if (hold.failure)
            return route.fulfill({
              status: 503,
              json: { detail: "Late fixture route error" },
            });
        }
      }
    } else {
      writes.at(-1).status = response.status();
      appliedTag = response.headers().etag;
      applyResponse.resolve();
      if (!stale) await applyAcknowledgment.promise;
    }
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
  const marker = (name) =>
    page.locator("[data-scene-marker]").getByText(name, { exact: true });
  const toggle = button("View from trajectory camera");
  const orbit = button("Return to orbit camera");
  const frame = () => page.evaluate(() => window.readReviewFrame?.());
  const anchorOverlay = () =>
    page
      .locator(
        '[data-scene-marker]:has(> [data-marker-glyph="anchor"]) > span:not([role])',
      )
      .evaluateAll((labels) =>
        labels
          .map((label) => {
            const rect = label.getBoundingClientRect();
            const button = label.parentElement.querySelector("button");
            const hitRect = button?.getBoundingClientRect();
            return {
              label: label.textContent,
              position: [rect.x, rect.y],
              button: button?.getAttribute("aria-label") ?? null,
              hit:
                !!hitRect &&
                document.elementFromPoint(
                  hitRect.x + hitRect.width / 2,
                  hitRect.y + hitRect.height / 2,
                ) === button,
            };
          })
          .sort(
            (a, b) =>
              a.label.localeCompare(b.label) || a.position[1] - b.position[1],
          ),
      );
  const queueSplitCapture = () =>
    page.evaluate(() => {
      window.reviewFrames.length = 0;
      window.splitPixels = "waiting";
      window.splitCapture = window.captureReviewPixels().then(
        (value) => {
          window.splitPixels = "copied";
          return value;
        },
        (error) => {
          window.splitPixels = error.message;
          return null;
        },
      );
    });
  const waitRoute = (present) =>
    page.waitForFunction(
      ({ independentX, present, routeId, activeRenderer }) => {
        const frame = window.readReviewFrame?.();
        return (
          frame?.backend === activeRenderer &&
          frame.ids.includes(routeId) === present &&
          Math.abs(frame.x - independentX) < 1e-6
        );
      },
      { independentX, present, routeId, activeRenderer },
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
  async function screenshot(label, surface = page) {
    if (!capture) return;
    await mkdir(capture, { recursive: true });
    await surface.screenshot({
      path: join(
        capture,
        `${mobile ? "touch-" : ""}${trajectoryCase}-${label}.png`,
      ),
      animations: "disabled",
    });
  }
  async function writeReceipt() {
    assert.deepEqual(errors, []);
    const receipt = {
      trajectoryCase,
      viewport,
      ...(mobile && { input: "touch" }),
      frames,
      reads: Object.fromEntries(reads),
      writes,
      errors,
    };
    if (capture)
      await writeFile(
        join(capture, `${label}-browser.json`),
        JSON.stringify(receipt, null, 2),
      );
    console.log(JSON.stringify(receipt));
  }
  try {
    await page.addInitScript(() =>
      localStorage.setItem("camera-path-theme", "dark"),
    );
    await page.goto(
      `${origin}/scripts/scene-review-fixture/http.html?${new URLSearchParams({ project, model: independent, trajectory: "1", ...(!mobile && { handoff: "1" }), ...(submission && { renderer: activeRenderer, submission: "1" }) })}`,
      { waitUntil: "commit" },
    );
    await page.waitForFunction(() => window.readReviewFrame, null, {
      timeout: 45000,
    });
    if (mobile) {
      assert.equal(
        await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches),
        true,
      );
      const sheet = page.locator(".mobile-point-sheet");
      const scrub = page.getByRole("slider", { name: "Playback position" });
      const expand = button("Expand timeline");
      const collapse = button("Collapse timeline");
      const restart = button("Restart");
      await waitRoute(true);
      await page.evaluate(async () => {
        await window.editor.ready();
        window.editor.setCamera({
          ...window.editor.getCamera(),
          position: [0, 7, 18],
          target: [0, -2, 1],
        });
      });
      await page.waitForFunction(
        () => window.readReviewFrame().camera[2] === 18,
      );
      await button(`Open comment: ${title}`).tap({ timeout: 45000 });
      await sheet.waitFor();
      await pressed("After").waitFor();
      await waitRoute(true);
      await inThread
        .getByText("Proposed input for a blue camera scene")
        .waitFor();
      frames.after = await frame();
      await screenshot("after");
      const verifySelection = async () =>
        assert.deepEqual(
          await page.evaluate(() => window.readReviewMobilePoint()),
          { kind: "comment", id: pin },
        );
      await button("Before").tap();
      await pressed("Before").waitFor();
      await inThread
        .getByText(saved ? "Saved baseline input" : "No saved pipeline draft.")
        .waitFor();
      await waitRoute(saved);
      await verifySelection();
      frames.before = await frame();
      await screenshot("before");
      if (saved) {
        // Start directly from the open sheet before entering Camera View.
        await button("Play").tap();
        await sheet.waitFor({ state: "hidden" });
        await pressed("Before").waitFor();
        await page.waitForFunction(() => {
          const { playback } = window.readReviewFrame();
          return playback.playing && playback.pathPosition > 0.02;
        });
        await verifySelection();
        frames.beforeOrbitPlay = await frame();
        await button("Pause").tap();
        await sheet.waitFor();
        assert.equal(await restart.count(), 0);
        await expand.tap();
        assert.equal(await collapse.getAttribute("aria-expanded"), "true");
        assert.equal(await restart.count(), 0);
        const range = await scrub.boundingBox();
        await scrub.tap({ position: { x: 2, y: range.height / 2 } });
        await page.waitForFunction(
          () => window.readReviewFrame().playback.elapsed === 0,
        );
        // Restore the compact bar for the inherited Camera View gestures.
        await collapse.tap();
        assert.equal(await expand.getAttribute("aria-expanded"), "false");
        await verifySelection();
        await toggle.tap();
        await sheet.waitFor({ state: "hidden" });
        await checkPose(4, -3.1, -2.9);
        await verifySelection();
        await scrub.tap();
        await checkPose(4, -0.3, 0.3);
        frames.beforeScrub = await frame();
        await screenshot("camera-view");
        await button("Play").tap();
        await checkPose(4, 0.35, 2.8);
        frames.beforeCameraPlay = await frame();
        assert.equal(frames.beforeCameraPlay.playback.playing, true);
        await button("After").tap();
        await checkPose(0, -3.1, -2.9);
        await verifySelection();
        assert.equal((await frame()).playback.playing, false);
      } else {
        assert.equal(await toggle.isEnabled(), false);
        assert.equal(await button("Play").count(), 0);
        await button("After").tap();
        await toggle.tap();
        await checkPose(0, -3.1, -2.9);
        await button("Play").tap();
        await checkPose(0, -2.8, -0.2);
        await button("Before").tap();
        await sheet.waitFor();
        await pressed("Before").waitFor();
        await waitRoute(false);
        assert.equal(await toggle.isEnabled(), false);
        assert.equal(await button("Play").count(), 0);
        frames.emptyFallback = await frame();
        assert.equal(frames.emptyFallback.playback.playing, false);
        await verifySelection();
        await button("After").tap();
        await waitRoute(true);
        assert.equal((await frame()).cameraMode, "orbit");
        assert.equal((await frame()).playback.playing, false);
        await toggle.tap();
        await checkPose(0, -3.1, -2.9);
      }
      await pressed("After").waitFor();
      await expand.tap();
      assert.equal(await collapse.getAttribute("aria-expanded"), "true");
      await page.getByText("Read-only comparison", { exact: true }).waitFor();
      assert.equal(await orbit.isEnabled(), true);
      await verifySelection();
      assert.equal(await apply.count(), 0);
      frames.afterCamera = await frame();
      await screenshot("after-camera-view");
      await button("Close review").tap();
      await pressed("After").waitFor({ state: "hidden" });
      assert.equal(
        await page.evaluate(() => window.readReviewMobilePoint()),
        null,
      );
      await orbit.tap();
      await sheet.waitFor({ state: "hidden" });
      if (saved) {
        await button(`Open comment: ${title}`).tap();
        await button("Before").tap();
        await toggle.tap();
        await checkPose(4, -3.1, -2.9);
        await verifySelection();
        await page.evaluate(
          (id) => window.switchReviewProject(id),
          nextProject,
        );
        await page.waitForFunction(
          (id) => window.readReviewFrame?.().project === id,
          nextProject,
        );
        await pressed("Before").waitFor({ state: "hidden" });
        await sheet.waitFor({ state: "hidden" });
        assert.equal(
          await page.evaluate(() => window.readReviewMobilePoint()),
          null,
        );
        assert.equal((await frame()).cameraMode, "orbit");
      }
      assert.deepEqual(writes, []);
      await writeReceipt();
      return;
    }
    await button(`Open comment: ${title}`).click({ timeout: 45000 });
    await pressed("After").waitFor();
    await inThread
      .getByText("Proposed input for a blue camera scene")
      .waitFor();
    if (submission)
      await page.waitForFunction(() => window.readReviewFrame()?.viewMatrix);
    await page.evaluate(async (submission) => {
      if (!submission) await window.editor.ready();
      window.editor.setCamera({
        ...window.editor.getCamera(),
        position: [0, 5, 12],
        target: [0, 1, 0],
      });
      if (!submission) await window.editor.waitForFrame();
    }, submission);
    await waitRoute(true);
    const canvas = await page.locator("canvas").elementHandle();
    const afterProbe = await frame();
    await screenshot("after");
    await screenshot("pipeline-after", inThread);
    if (mixed) {
      await marker("Selected anchor").waitFor();
      await marker("Peer anchor").waitFor();
      assert.equal(await button("Anchor: Selected anchor").count(), 0);
      assert.equal(await button("Anchor: Peer anchor").count(), 0);
    }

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
    await screenshot("pipeline-before", inThread);
    if (mixed) {
      await marker("Selected anchor").waitFor({ state: "hidden" });
      await marker("Peer anchor").waitFor();
    }
    frames.before = beforeProbe;
    frames.after = afterProbe;

    if (submission) {
      const step = () => page.evaluate(() => window.stepSubmissionFrame());
      const readChat = () =>
        page.evaluate(() => window.readReviewChatMessage());
      const probePick = (point) =>
        page.evaluate((point) => window.probeSubmissionPick(point), point);
      const heldStem = [-2, 1.75, 1];
      const successorStem = [1, 1.75, 0];
      const peerStem = [-1, 1.75, 0];
      async function clickStem(phase, point, id, label) {
        const hit = await probePick(point);
        assert.equal(hit.onCanvas, true, `${phase}: hit must bypass the DOM`);
        assert.equal(hit.id, id, `${phase}: wrong canvas pick`);
        if (id) assert.equal(hit.part, "anchor-selection-collider");
        await page.evaluate(() => window.clearSubmissionChat());
        await page.mouse.click(hit.x, hit.y);
        const message = await readChat();
        assert.equal(message, label ? `@${label} ` : "", phase);
        return { ...hit, message };
      }
      allowApply = true;
      await apply.click();
      await applyResponse.promise;
      await page.waitForFunction(
        () => window.readReviewFrame().frameKind === "held",
      );
      await page.evaluate(() => window.setSubmissionLoop("never"));
      const heldOverlay = mixedSubmission && (await anchorOverlay());
      const heldID = mixedSubmission && `anchor:${heldAnchor.id}`;
      let heldPick;
      let retiredPick;
      let earlyPick;
      if (heldOverlay) {
        assert.ok(
          !heldOverlay.some(({ label }) => label === "Selected anchor"),
        );
        assert.ok(
          heldOverlay.some(
            ({ label, button }) => label === "Peer anchor" && !button,
          ),
        );
        assert.ok(
          heldOverlay.some(({ hit }) => hit),
          "held overlay includes a real saved hit target",
        );
        assert.equal((await frame()).successorStaged, false);
        heldPick = await clickStem(
          "held before staging",
          heldStem,
          heldID,
          heldAnchor.label,
        );
      }
      applyAcknowledgment.resolve();
      await page.waitForFunction(
        () => window.readReviewFrame().successorStaged,
      );
      await page.waitForFunction(() => {
        if (window.readReviewFrame().committedSuccessor) return true;
        window.stepSubmissionFrame();
        return false;
      });
      const held = await page.evaluate(() => window.readSubmissionWitness());
      assert.ok(
        held.lastDraw === "held" && held.calls > 0 && held.sequence > 0,
        "the last completed draw before the successor commit was held",
      );
      const coherent = await canvas.screenshot({ animations: "disabled" });
      assert.equal((await frame()).committedSuccessor, true);
      const committedOverlay = mixedSubmission && (await anchorOverlay());
      const committedAnchorHandles =
        mixedSubmission && (await frame()).anchorHandles;
      const swapped = trajectoryCase === "submission-owner";
      let nextTag = appliedTag;
      let retired;
      if (swapped) {
        retired = await page.evaluate(() => window.stepAfterRendererSwap());
      } else if (trajectoryCase === "submission-lease") {
        retired = await page.evaluate(() => window.stepAfterSceneRefresh());
        assert.equal(
          retired.etag,
          appliedTag,
          "the scene refresh did not advance the revision",
        );
      } else {
        const inFlight = [...pending];
        projectReadBarrier = Promise.withResolvers();
        await Promise.allSettled(inFlight);
        nextTag = await advance(
          appliedTag,
          "Advance after React committed the successor",
        );
        await page.evaluate(() => {
          window.submissionBodyRead = false;
          void window.observeSubmissionRevision().then(() => {
            window.submissionBodyRead = true;
          });
        });
        await page.waitForFunction(
          (revision) => window.readReviewFrame().revision === revision,
          Number(nextTag.slice(1, -1)),
        );
        assert.equal(
          await page.evaluate(() => window.submissionBodyRead),
          false,
        );
        assert.equal((await frame()).committedSuccessor, true);
        retired = await step();
      }
      assert.equal(
        retired.draws,
        0,
        `${activeRenderer} submitted a successor retired after React commit`,
      );
      assert.equal(
        retired.sequence,
        swapped ? undefined : held.sequence,
        "skips do not advance capture serials",
      );
      assert.equal((await frame()).held, true);
      assert.equal((await frame()).applyEnabled, false);
      assert.ok(
        coherent.equals(await canvas.screenshot({ animations: "disabled" })),
        "the held pixels stay visible",
      );
      if (heldOverlay) {
        assert.deepEqual(
          await anchorOverlay(),
          heldOverlay,
          "retiring the committed successor must not advance the held anchor labels or hit targets",
        );
        assert.deepEqual(
          committedOverlay,
          heldOverlay,
          "React commit must not advance the anchor overlay before native acknowledgment",
        );
        assert.deepEqual(
          committedAnchorHandles.filter(([x]) => x === 1),
          [],
        );
        retiredPick = await clickStem(
          "held after rejected draw",
          heldStem,
          heldID,
          heldAnchor.label,
        );
        assert.deepEqual(retiredPick, heldPick, "same held canvas target");
        // The marked anchor is a reference in either surface, not an edit.
        const heldButton = button(`Anchor: ${heldAnchor.label}`);
        await heldButton.click({ button: "right" });
        assert.equal(
          await page
            .getByText(`Delete anchor ${heldAnchor.label}`, { exact: true })
            .count(),
          0,
        );
        const bounds = await heldButton.boundingBox();
        assert.ok(bounds);
        const x = bounds.x + bounds.width / 2;
        const y = bounds.y + bounds.height / 2;
        const heldCamera = (await frame()).camera;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x, y - 18);
        assert.equal(
          await page.evaluate(() => window.readPlacementTool()),
          null,
        );
        await page.mouse.up();
        assert.deepEqual((await frame()).camera, heldCamera);
        earlyPick = await clickStem(
          "successor before acknowledgment",
          successorStem,
          null,
        );
      }
      if (projectReadBarrier) {
        releaseSubmissionBody();
        projectReadBarrier.resolve();
        await page.waitForFunction(() => window.submissionBodyRead);
        await page.evaluate(async (mixedSubmission) => {
          await Promise.all([
            window.refreshReviewCanonical(),
            window.refreshReviewTrajectory(),
            ...(mixedSubmission ? [window.refreshReviewAnchors()] : []),
          ]);
        }, mixedSubmission);
      }
      if (!swapped) {
        await page.evaluate(() => window.setSubmissionLoop("demand"));
        await page.waitForFunction(() => !window.readReviewFrame().held);
        const successor = await page.evaluate(() =>
          window.reviewFrames.find(
            ({ frameKind }) => frameKind === "successor",
          ),
        );
        assert.equal(`"${successor?.trajectoryRevision}"`, nextTag);
        assert.equal(successor.poseZ, 0);
        assert.equal(successor.x, independentX);
        if (mixedSubmission) {
          assert.deepEqual(
            successor.anchorRings.filter(([x]) => x === 1),
            [[1, 1, 0]],
            "the very first native successor includes the saved 3D anchor at its authoritative position",
          );
          assert.deepEqual(
            successor.anchorHandles.filter(([x]) => x === 1),
            [],
            "3D hit ownership is not available before acknowledgment either",
          );
          assert.deepEqual(
            successor.anchorRings.filter(([x]) => x === -1),
            [[-1, 1, 0]],
          );
          assert.deepEqual(
            successor.anchorRings.filter(([x]) => x === -2),
            [[-2, 1, 1]],
            "one rendered ring for the retained anchor",
          );
          assert.deepEqual(
            successor.anchorHandles.filter(([x]) => x === -2),
            [[-2, 2.6, 1]],
            "one held hit geometry owner during the first successor draw",
          );
          const savedButton = button("Anchor: Selected anchor");
          await savedButton.waitFor();
          await marker("Peer anchor").waitFor();
          assert.equal(await marker("Selected anchor").count(), 1);
          assert.equal(await savedButton.count(), 1);
          assert.equal(await button("Anchor: Peer anchor").count(), 0);
          const anchors = await fetch(`${backend}${projectPath}/anchors`, {
            headers: auth,
          });
          assert.equal(anchors.status, 200);
          assert.equal(anchors.headers.get("etag"), nextTag);
          const [selected] = (await anchors.json()).filter(
            ({ label }) => label === "Selected anchor",
          );
          assert.ok(selected, "the new pick is the exact saved API record");
          const savedPick = await clickStem(
            "saved after acknowledgment",
            successorStem,
            `anchor:${selected.id}`,
            selected.label,
          );
          const peerPick = await clickStem("peer stays draft", peerStem, null);
          await savedButton.click();
          assert.equal(await readChat(), "@Selected anchor ");
          frames.anchorSubmission = {
            heldOverlay,
            heldPick,
            retiredPick,
            earlyPick,
            savedPick,
            peerPick,
            retiredOverlayUnchanged: true,
            committedOverlayUnchanged: true,
            firstNativeAnchorPosition: [1, 1, 0],
            savedHandler: true,
            peerStillDraft: true,
            heldAuthoringBlocked: true,
          };
        }
      }
      assert.deepEqual(writes, [
        {
          method: "POST",
          path: applyPath,
          etag,
          body: reviewedPayload,
          status: 200,
        },
      ]);
      frames.submission = {
        activeRenderer,
        appliedTag,
        nextTag,
        held,
        retired,
        heldPixelsUnchanged: true,
        recoveredInDemand: !swapped,
      };
      await writeReceipt();
      return;
    }

    if (pipelineLag) {
      assert.equal(beforeProbe.trajectoryRevision, Number(etag.slice(1, -1)));
      assert.equal(beforeProbe.poseZ, 4);
      const path = projectPath + "/trajectory/compiled";
      const reviewedTag = await advance(
        etag,
        "Rename without changing the route",
      );
      const lagging = holdGet(path, { etag: reviewedTag });
      await page.evaluate(async () => {
        void window.refreshReviewTrajectory();
        await window.refreshReviewCanonical();
      });
      assert.equal(await lagging.arrived.promise, reviewedTag);
      await page.waitForFunction(
        (revision) => window.readReviewFrame().revision === revision,
        Number(reviewedTag.slice(1, -1)),
      );
      // The exact reviewed If-Match is asserted below; the old route must
      // still be drawn on that newer proposal presentation before Apply.
      await apply.and(page.locator("button:enabled")).waitFor();
      await page.evaluate(() => (window.reviewFrames.length = 0));
      await page.waitForFunction(() => window.reviewFrames.length >= 2);
      const prior = await frame();
      assert.equal(prior.trajectoryRevision, beforeProbe.trajectoryRevision);
      assert.ok(prior.ids.includes(routeId));
      assert.equal(prior.poseZ, 4);
      assert.deepEqual(writes, []);

      await page.evaluate(() => (window.reviewFrames.length = 0));
      allowApply = true;
      await apply.click();
      await applyResponse.promise;
      const heldFrames = () =>
        page.evaluate(() =>
          window.reviewFrames.filter(({ frameKind }) => frameKind === "held"),
        );
      await page.waitForFunction(() =>
        window.reviewFrames.some(({ frameKind }) => frameKind === "held"),
      );
      function assertHeld(observations) {
        assert.ok(observations.length);
        for (const observed of observations) {
          assert.equal(
            observed.trajectoryRevision,
            prior.trajectoryRevision,
            "held pipeline-only Apply must keep the last displayed route",
          );
          assert.ok(observed.visibleModels.some(({ id }) => id === routeId));
          assert.equal(observed.poseZ, prior.poseZ);
          assert.equal(observed.x, independentX);
          assert.equal(observed.applyEnabled, false);
          comparePose(observed, prior);
        }
      }
      assertHeld(await heldFrames());

      applyAcknowledgment.resolve();
      await page
        .getByText("Scene proposal applied.", { exact: true })
        .waitFor();
      await page.waitForFunction(
        () => window.readReviewFrame().successorStaged,
      );
      lagging.finish();
      const currentRoute = holdGet(path, { etag: appliedTag });
      assert.equal(await currentRoute.arrived.promise, appliedTag);
      assertHeld(await heldFrames());
      assert.equal(
        await page.evaluate(() =>
          window.reviewFrames.some(
            ({ frameKind }) => frameKind === "successor",
          ),
        ),
        false,
        "a completed stale compiled read cannot authorize successor pixels",
      );
      currentRoute.finish();
      await page.waitForFunction(() => !window.readReviewFrame().held);
      const successor = await page.evaluate(() =>
        window.reviewFrames.find(({ frameKind }) => frameKind === "successor"),
      );
      assert.ok(successor?.visibleModels.some(({ id }) => id === routeId));
      assert.equal(
        successor.trajectoryRevision,
        Number(appliedTag.slice(1, -1)),
      );
      assert.equal(successor.poseZ, prior.poseZ);
      assert.equal(successor.x, independentX);
      assert.deepEqual(writes, [
        {
          method: "POST",
          path: applyPath,
          etag: reviewedTag,
          body: reviewedPayload,
          status: 200,
        },
      ]);
      frames.pipelineLag = {
        reviewedTag,
        appliedTag,
        heldDraws: (await heldFrames()).length,
        heldRouteRevision: prior.trajectoryRevision,
        heldPoseZ: prior.poseZ,
        successorRouteRevision: successor.trajectoryRevision,
      };
      await writeReceipt();
      return;
    }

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
    await page.waitForFunction(
      () => window.readReviewFrame().selectedTrajectory,
    );
    await page.mouse.click(hit.x, hit.y, { button: "right" });
    assert.equal(
      await page.getByText("Delete trajectory", { exact: true }).count(),
      0,
    );
    await button("Expand timeline").click();
    await page.getByText("Read-only comparison", { exact: true }).waitFor();
    assert.equal((await frame()).selectedTrajectory, true);
    assert.equal(
      await pressed("After").count(),
      1,
      "selection must not close the reviewed thread",
    );
    await toggle.click();
    await checkPose(0, -3.1, -2.9);
    if (split) {
      await orbit.click();
      let tag = etag;
      for (const sceneFirst of [true, false]) {
        const name = sceneFirst ? "scene-first" : "route-first";
        // Advance the actual disposable revision without changing scene bytes,
        // the saved route, or either proposal. Hold whichever read arrives last.
        tag = await advance(tag, `Independent ${name} change`);
        const hold = holdGet(
          projectPath +
            (sceneFirst ? "/trajectory/compiled" : "/scene-objects"),
        );
        await page.evaluate(async (sceneFirst) => {
          const scene = window.refreshReviewCanonical;
          const route = window.refreshReviewTrajectory;
          void (sceneFirst ? route() : scene());
          await (sceneFirst ? scene() : route());
        }, sceneFirst);
        assert.equal(await hold.arrived.promise, tag);
        await queueSplitCapture();
        await page.waitForFunction(() => window.reviewFrames.length >= 8);
        assert.equal(
          await page.evaluate(() => window.splitPixels),
          "waiting",
          `${name}: must not copy before both canonical revisions match`,
        );
        hold.finish();
        const pixels = await page.evaluate(() => window.splitCapture);
        assert.match(pixels?.png ?? "", /^data:image\/png;base64,iVBORw0KGgo/);
        const copied = await page.evaluate(() =>
          window.reviewFrames.find(({ frameKind }) => frameKind === "capture"),
        );
        assert.equal(`"${copied?.trajectoryRevision}"`, tag);
        frames[name] = { revision: tag, withheldPixels: true };
      }
      tag = await advance(tag, "Independent capture failure change");
      const failedRoute = holdGet(projectPath + "/trajectory/compiled", {
        failure: true,
      });
      await page.evaluate(() => window.refreshReviewCanonical());
      await queueSplitCapture();
      assert.equal(await failedRoute.arrived.promise, tag);
      assert.equal(await page.evaluate(() => window.splitCapture), null);
      assert.match(
        await page.evaluate(() => window.splitPixels),
        /could not capture/i,
      );
      await queueSplitCapture();
      failedRoute.finish();
      const recovered = await page.evaluate(() => window.splitCapture);
      assert.match(recovered?.png ?? "", /^data:image\/png;base64,iVBORw0KGgo/);
      frames.lateError = {
        revision: tag,
        expiredRequest: true,
        nextCopied: true,
      };
      assert.deepEqual(writes, []);
      await writeReceipt();
      return;
    }
    if (!stale) {
      const { png, cameraZ, sample } = await page.evaluate((saved) => {
        window.reviewFrames.length = 0;
        return window.captureReviewPixels(saved ? [4, 1, 4] : undefined);
      }, saved);
      assert.match(png, /^data:image\/png;base64,iVBORw0KGgo/);
      const copied = await page.evaluate(() =>
        window.reviewFrames.find(({ frameKind }) => frameKind === "capture"),
      );
      frames.canonicalCapture = {
        cameraZ: Math.round(cameraZ * 1e6) / 1e6,
        x: copied.x,
        poseZ: copied.poseZ,
      };
      if (saved) frames.savedCapturePixel = sample;
      await checkPose(0, -3.1, -2.9);
    }
    const scrub = page.getByRole("slider", { name: "Playback position" });
    const midTime = await page.evaluate(() =>
      window.secondsAtReviewRouteProgress(0.5),
    );
    await scrub.fill(String(Number(midTime.toFixed(9))));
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
      if (holdDraftRoute) await button("After").click();
      await waitRoute(saved || holdDraftRoute);
      await page.evaluate(() => (window.reviewFrames.length = 0));
      allowApply = true;
      await apply.click();
      if (stale)
        await page
          .getByRole("alert")
          .filter({ hasText: "The proposal was not applied" })
          .waitFor();
      else {
        await applyResponse.promise;
        await page.waitForFunction(() =>
          window.reviewFrames.some(({ frameKind }) => frameKind === "held"),
        );
        const held = await frame();
        assert.equal(held.ids.includes(routeId), saved || holdDraftRoute);
        assert.equal(held.poseZ, holdDraftRoute ? 0 : saved ? 4 : undefined);
        assert.equal(held.trajectoryRevision, Number(etag.slice(1, -1)));
        if (mixed) {
          assert.equal(await marker("Selected anchor").count(), 0);
          await marker("Peer anchor").waitFor();
        }
        frames.held = {
          route: held.ids.includes(routeId),
          poseZ: held.poseZ,
          revision: held.trajectoryRevision,
        };
        const discovery =
          superseded && holdGet(discoveryPath, { etag: appliedTag });
        applyAcknowledgment.resolve();
        await page
          .getByText("Scene proposal applied.", { exact: true })
          .waitFor();
        let nextRevision;
        if (discovery) {
          assert.equal(await discovery.arrived.promise, appliedTag);
          const nextTag = await advance(
            appliedTag,
            "Independent change after confirmed Apply",
          );
          nextRevision = Number(nextTag.slice(1, -1));
          const resource = holdGet(
            projectPath + (mixed ? "/anchors" : "/trajectory/compiled"),
          );
          await page.evaluate(async (mixed) => {
            if (mixed) {
              void window.refreshReviewAnchors();
              await window.refreshReviewTrajectory();
            } else void window.refreshReviewTrajectory();
            await window.refreshReviewCanonical();
          }, mixed);
          assert.equal(await resource.arrived.promise, nextTag);
          discovery.finish();
          await page.waitForFunction(() => {
            const current = window.readReviewFrame?.();
            return current?.successorStaged || !current?.held;
          });
          await page.evaluate(() => (window.reviewFrames.length = 0));
          await page.waitForFunction(() => window.reviewFrames.length >= 8);
          const held = await frame();
          assert.equal(
            held.held,
            true,
            `must not acknowledge a successor with older ${mixed ? "anchors" : "compiled route"}`,
          );
          assert.equal(held.poseZ, 4);
          assert.equal(held.applyEnabled, false);
          assert.equal(
            await page.evaluate(() =>
              window.reviewFrames.some(
                ({ frameKind }) => frameKind === "successor",
              ),
            ),
            false,
          );
          if (mixed) {
            assert.equal(await marker("Selected anchor").count(), 0);
            await marker("Peer anchor").waitFor();
          }
          resource.finish();
        }
        await page.waitForFunction(() => !window.readReviewFrame?.().held);
        await toggle.and(page.locator("button:enabled")).waitFor();
        const firstSuccessor = await page.evaluate(() =>
          window.reviewFrames.find(
            ({ frameKind }) => frameKind === "successor",
          ),
        );
        assert.ok(
          firstSuccessor,
          "the canvas must present the exact authoritative successor",
        );
        if (superseded) {
          assert.equal(firstSuccessor.trajectoryRevision, nextRevision);
          frames.superseded = { heldUntilRevision: nextRevision };
        }
        if (mixed) {
          await button("Anchor: Selected anchor").waitFor();
          await marker("Peer anchor").waitFor();
          assert.equal(await button("Anchor: Peer anchor").count(), 0);
          frames.mixed = {
            heldUntilAnchorRevision: nextRevision,
            selectedSaved: true,
            peerStillDraft: true,
          };
        }
        frames.firstSuccessor = {
          route: firstSuccessor.visibleModels.some(({ id }) => id === routeId),
          poseZ: firstSuccessor.poseZ,
          x: firstSuccessor.x,
        };
      }
      assert.deepEqual(writes, [
        {
          method: "POST",
          path: applyPath,
          etag,
          body: reviewedPayload,
          status: stale ? 409 : 200,
        },
      ]);
    }
    await writeReceipt();
    if (!stale)
      assert.deepEqual(frames.canonicalCapture, {
        cameraZ: saved ? 4 : beforeProbe.camera[2],
        poseZ: saved ? 4 : undefined,
        x: -2.5,
      });
    if (saved && !stale) {
      const [red, green, blue, alpha] = frames.savedCapturePixel ?? [];
      assert.ok(
        alpha === 255 && red > green + 35 && red > blue + 35,
        "the copied canonical raster must contain the red cube on the saved route",
      );
    }
    if (!capture && !stale)
      assert.deepEqual(frames.firstSuccessor, {
        route: true,
        poseZ: 0,
        x: independentX,
      });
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
    projectReadBarrier?.resolve();
    releaseSubmissionBody();
    for (const hold of heldGets.values()) hold.finish();
    applyResponse.resolve();
    applyAcknowledgment.resolve();
    await Promise.allSettled([...pending]);
    await page.close();
  }
}
