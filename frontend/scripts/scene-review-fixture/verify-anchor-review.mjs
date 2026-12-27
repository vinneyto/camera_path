import assert from "node:assert/strict";
import { join } from "node:path";

export async function verifyAnchorReview({
  browser,
  origin,
  renderer,
  token,
  config,
}) {
  const {
    project,
    backend,
    anchorCase,
    capture,
    title,
    applyPath,
    etag,
    revision,
    saved,
    selected,
    independent,
    anchorBody,
    model,
  } = config;
  const guest = anchorCase === "guest";
  const onlyBefore = anchorCase === "only-before";
  const fromBefore = anchorCase === "before" || onlyBefore;
  const viewport = { width: 1100, height: 680 };
  const page = await browser.newPage({
    viewport,
    deviceScaleFactor: 1,
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(20000);
  const projectPath = `/api/v1/projects/${project}`;
  const anchorsPath = `${projectPath}/anchors`;
  const discoveryPath = `${projectPath}/${guest ? "public-comment-scene-diffs" : "comment-scene-diffs"}`;
  const writes = [];
  const anchorReads = [];
  const errors = [];
  const failedReads = [];
  const privateReads = [];
  const inFlight = new Set();
  const acknowledgment = Promise.withResolvers();
  const release = Promise.withResolvers();
  const savedRead = Promise.withResolvers();
  const releaseSavedRead = Promise.withResolvers();
  const appliedTag = `"${Number(etag.slice(1, -1)) + 1}"`;
  let stop = false;
  let allowApply = false;
  let earlyAnchorRefresh = false;
  let earlyAnchorTag;
  let discovery = false;
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", (response) => {
    if (response.status() >= 400)
      failedReads.push([new URL(response.url()).pathname, response.status()]);
  });
  async function proxy(route) {
    const request = route.request();
    const {
      origin: requestedOrigin,
      pathname,
      search,
    } = new URL(request.url());
    if (requestedOrigin !== origin) return route.abort("blockedbyclient");
    if (!pathname.startsWith("/api/v1/")) return route.continue();
    if (stop) return route.abort();
    if (request.method() !== "GET") {
      writes.push({
        path: pathname,
        method: request.method(),
        etag: request.headers()["if-match"],
        body: request.postDataJSON(),
      });
      if (
        !allowApply ||
        request.method() !== "POST" ||
        pathname !== applyPath ||
        writes.length !== 1
      )
        return route.abort("blockedbyclient");
    }
    if (
      guest &&
      (pathname === `${projectPath}/comment-scene-diffs` ||
        pathname.endsWith("/scene-diff"))
    )
      privateReads.push(pathname);
    const response = await route.fetch({
      url: `${backend}${pathname}${search}`,
      headers: {
        ...request.headers(),
        connection: "close",
        ...(!guest && { Authorization: `Bearer ${token}` }),
      },
      maxRedirects: 0,
      maxRetries: 0,
    });
    if (pathname === discoveryPath && response.ok()) discovery = true;
    if (pathname === anchorsPath) {
      const tag = response.headers().etag;
      anchorReads.push({ status: response.status(), tag });
      if (allowApply && tag === appliedTag && !earlyAnchorRefresh) {
        savedRead.resolve(true);
        await releaseSavedRead.promise;
      }
    }
    if (pathname === applyPath) {
      acknowledgment.resolve({
        status: response.status(),
        receipt: await response.json(),
      });
      await release.promise;
    }
    return route.fulfill({ response });
  }
  await page.route("**/*", (route) => {
    const task = proxy(route);
    inFlight.add(task);
    return task.finally(() => inFlight.delete(task));
  });

  const button = (name) => page.getByRole("button", { name, exact: true });
  const marker = button(`Open comment: ${title}`);
  const before = button("Before");
  const after = button("After");
  const apply = button("Apply changes");
  const proposed = independent ? [...selected, independent] : selected;
  const all = [...saved, ...proposed];
  const withoutSelected = independent ? [...saved, independent] : saved;
  const query = new URLSearchParams({
    project,
    model,
    renderer,
    anchorReview: "1",
  });
  const url = `${origin}/scripts/scene-review-fixture/http.html?${query}`;
  async function frameCamera() {
    await page.waitForFunction(() => window.frameAnchorFixture?.(), null, {
      timeout: 45000,
    });
  }
  async function expectMarkers(expected) {
    await page.waitForFunction(
      ({ expected, renderer }) => {
        if (
          window.readReviewFrame?.()?.backend !== renderer ||
          !window.projectAnchorPoint
        )
          return false;
        const anchors = [
          ...document.querySelectorAll("[data-scene-marker]"),
        ].filter((element) =>
          element.querySelector('[data-marker-glyph="anchor"]'),
        );
        if (anchors.length !== expected.length) return false;
        return expected.every(({ label, world }) => {
          const node = anchors.find(
            (element) => element.querySelector("span")?.textContent === label,
          );
          if (!node) return false;
          const projected = window.projectAnchorPoint(world);
          const rect = node.getBoundingClientRect();
          return (
            Math.hypot(projected.x - rect.x, projected.y - rect.y) < 1 &&
            rect.x > 0 &&
            rect.x < innerWidth &&
            rect.y > 0 &&
            rect.y < innerHeight
          );
        });
      },
      { expected, renderer },
    );
  }
  async function assertUnchanged() {
    const response = await fetch(`${backend}${anchorsPath}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("etag"), etag);
    assert.equal(await response.text(), anchorBody);
    assert.deepEqual(writes, []);
  }
  const readInteraction = () =>
    page.evaluate(() => window.readAnchorInteraction());
  const screenshot = (side) =>
    page.screenshot({
      path: join(capture, `${renderer}-${side}.png`),
      animations: "disabled",
    });

  try {
    await page.goto(url, { waitUntil: "commit" });
    await frameCamera();
    await marker.click();
    await before.and(page.locator("button:enabled")).waitFor();
    await frameCamera();
    const canvas = await page.locator("canvas").elementHandle();
    const fixedCamera = () =>
      page.evaluate(() => window.readReviewFrame().camera);
    const fixed = await fixedCamera();
    const position = ({ world }) =>
      page.evaluate((point) => window.projectAnchorPoint(point), world);
    assert.equal(await after.getAttribute("aria-pressed"), "true");
    if (guest) assert.equal(await apply.count(), 0);
    else await apply.and(page.locator("button:enabled")).waitFor();
    await expectMarkers(all);
    if (capture) await screenshot("after");
    const interaction = await readInteraction();
    await before.click();
    assert.equal(await before.getAttribute("aria-pressed"), "true");
    await expectMarkers(withoutSelected);
    if (capture) await screenshot("before");
    assert.deepEqual(await fixedCamera(), fixed);
    assert.equal(
      await canvas.evaluate(
        (element) => element === document.querySelector("canvas"),
      ),
      true,
    );
    assert.deepEqual(await readInteraction(), interaction);
    await after.click();
    await expectMarkers(all);
    assert.deepEqual(await fixedCamera(), fixed);
    for (const anchor of proposed) {
      assert.equal(await button(`Anchor: ${anchor.label}`).count(), 0);
      const { x, y } = await position(anchor);
      assert.equal(
        await page.evaluate(
          ({ x, y }) => document.elementFromPoint(x, y)?.tagName,
          { x, y: y - 10 },
        ),
        "CANVAS",
      );
      await page.mouse.click(x, y - 10);
      await page.mouse.click(x, y - 10, { button: "right" });
      assert.equal(
        await page
          .getByText(`Delete anchor ${anchor.label}`, { exact: true })
          .count(),
        0,
      );
      const { handles, referenceText } = await readInteraction();
      assert.equal(handles, interaction.handles);
      // The hit can pass through to the saved mesh, but must never reference a draft anchor.
      for (const draft of proposed)
        assert.ok(!referenceText.includes(draft.label));
    }
    if (!guest) {
      const savedMarker = button(`Anchor: ${saved[0].label}`);
      await savedMarker.click({ button: "right" });
      await page
        .getByText(`Delete anchor ${saved[0].label}`, { exact: true })
        .waitFor();
      await page.keyboard.press("Escape");
      await savedMarker.click();
      assert.notEqual(
        (await readInteraction()).referenceText,
        interaction.referenceText,
      );
    }
    // Drag from the preview's visible icon; a normal orbit gesture is fine,
    // but no anchor drag handle, composer reference, or mutation may appear.
    const { x, y } = await position(selected[1]);
    const beforeDrag = await readInteraction();
    await page.mouse.move(x, y - 10);
    await page.mouse.down();
    await page.mouse.move(x, y - 50, { steps: 6 });
    await page.mouse.up();
    await frameCamera();
    await expectMarkers(all);
    assert.deepEqual(await readInteraction(), beforeDrag);
    await assertUnchanged();
    assert.ok(discovery);
    assert.deepEqual(privateReads, []);
    assert.ok(
      anchorReads.some(({ status, tag }) => status === 200 && tag === etag),
    );

    if (!guest && !capture) {
      if (!(await apply.isVisible())) await marker.click();
      if (fromBefore) await before.click();
      const reviewedMarkers = fromBefore ? withoutSelected : all;
      await expectMarkers(reviewedMarkers);
      allowApply = true;
      await apply.click();
      const { status, receipt } = await Promise.race([
        acknowledgment.promise,
        page
          .waitForTimeout(15000)
          .then(() => assert.fail("Apply did not reach the disposable API")),
      ]);
      assert.equal(status, 200);
      assert.equal(receipt.reviewed_scene_revision, Number(etag.slice(1, -1)));
      assert.deepEqual(writes, [
        {
          path: applyPath,
          method: "POST",
          etag,
          body: { proposal_id: config.proposalId, revision },
        },
      ]);
      if (onlyBefore) {
        // A normal anchor-list refresh can win the race with the POST response.
        const applying = page.getByText("Applying scene proposal…", {
          exact: true,
        });
        await applying.waitFor();
        earlyAnchorRefresh = true;
        earlyAnchorTag = await page.evaluate(() =>
          window.refreshReviewAnchors(),
        );
        earlyAnchorRefresh = false;
        assert.equal(earlyAnchorTag, appliedTag);
        await page.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            ),
        );
        for (const anchor of selected)
          assert.equal(
            await button(`Anchor: ${anchor.label}`).count(),
            0,
            "A committed marker leaked into Before while Apply was pending",
          );
        assert.equal(
          await page.evaluate(() => window.readReviewFrame().held),
          true,
        );
        assert.ok(await applying.isVisible());
      }
      await expectMarkers(reviewedMarkers);
      release.resolve();
      await Promise.race([
        savedRead.promise,
        page
          .waitForTimeout(15000)
          .then(() =>
            assert.fail("No saved-anchor read at the committed revision"),
          ),
      ]);
      await expectMarkers(reviewedMarkers);
      for (const anchor of selected)
        assert.equal(await button(`Anchor: ${anchor.label}`).count(), 0);
      releaseSavedRead.resolve();
      await page
        .getByText("Scene proposal applied.", { exact: true })
        .waitFor();
      await expectMarkers(all);
      for (const anchor of selected)
        await button(`Anchor: ${anchor.label}`).waitFor();
      if (independent)
        assert.equal(await button(`Anchor: ${independent.label}`).count(), 0);
      if (onlyBefore)
        await page.waitForFunction(
          () => window.readReviewFrame?.()?.held === false,
        );
      assert.ok(
        anchorReads.some(
          ({ status, tag }) =>
            status === 200 && tag === `"${receipt.applied_scene_revision}"`,
        ),
      );
      await page.reload({ waitUntil: "commit" });
      await frameCamera();
      await expectMarkers(all);
      for (const anchor of selected)
        await button(`Anchor: ${anchor.label}`).waitFor();
      assert.equal(await marker.count(), 0);
      assert.equal(writes.length, 1);
    } else await assertUnchanged();
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        renderer,
        browser: browser.version(),
        anchorCase,
        viewport,
        before: withoutSelected,
        after: all,
        earlyAnchorTag,
        writes: writes.length,
      }),
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        anchorCase,
        renderer,
        errors,
        failedReads,
        anchorReads,
        discovery,
        writes,
        view: await page.evaluate(() => ({
          text: document.body.innerText,
          frame: window.readReviewFrame?.(),
          interaction: window.readAnchorInteraction?.(),
        })),
      }),
    );
    throw error;
  } finally {
    stop = true;
    release.resolve();
    releaseSavedRead.resolve();
    await Promise.allSettled([...inFlight]);
    await page.close();
  }
}
