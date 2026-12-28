import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";

export async function verifyStructuralReview({
  browser,
  origin,
  renderer,
  token,
  config,
}) {
  const {
    project,
    backend,
    structuralCase: lane,
    capture,
    title,
    source,
    sourcePath,
    sourceHash,
    unchanged,
    independent,
    independentPosition,
    parts,
    applyPath,
    etag,
    revision,
    sceneBody,
    draftBody,
    otherDraftPath,
    otherDraftBody,
    pinBody,
  } = config;
  const guest = lane === "guest";
  const viewport = { width: 1100, height: 680 };
  const page = await browser.newPage({
    viewport,
    deviceScaleFactor: 1,
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(15000);
  const projectPath = `/api/v1/projects/${project}`;
  const draftPath = applyPath.slice(0, -"/apply".length);
  const scoped = `${projectPath}/public-comment-scene-diffs`;
  const auth = { Authorization: `Bearer ${token}` };
  const reads = new Map();
  const guestPrivateReads = [];
  const writes = [];
  const errors = [];
  let allowApply = false;
  const pending = new Set();
  let draining = false;
  page.on("pageerror", (error) => errors.push(error.message));
  async function proxy(route) {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (url.origin !== origin) return route.abort("blockedbyclient");
    if (!path.startsWith("/api/v1/")) return route.continue();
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
        path !== applyPath ||
        method !== "POST" ||
        writes.length !== 1
      )
        return route.abort("blockedbyclient");
    } else if (draining) return route.abort();
    // The existing host can read the legacy Library index; a guest must not
    // fall back to per-asset Library metadata/content for the proposed parts.
    if (
      guest &&
      method === "GET" &&
      ((path.startsWith("/api/v1/library/") && path !== sourcePath) ||
        path === `${projectPath}/comment-scene-diffs` ||
        path.endsWith("/scene-diff"))
    )
      guestPrivateReads.push(path);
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
    if (method === "GET") {
      const contentType = response.headers()["content-type"];
      if (contentType?.startsWith("application/json")) {
        reads.set(path, { status: response.status() });
        return route.fulfill({
          response,
          body: (await response.text()).replaceAll(`${backend}/`, "/"),
        });
      }
      if (response.ok()) {
        const digest = createHash("sha256")
          .update(await response.body())
          .digest("hex");
        reads.set(path, { status: response.status(), digest });
      }
    }
    return route.fulfill({ response });
  }
  await page.route("**/*", (route) => {
    const job = proxy(route);
    pending.add(job);
    return job.finally(() => pending.delete(job));
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const before = button("Before");
  const after = button("After");
  const apply = button("Apply changes");
  const marker = button(`Open comment: ${title}`);
  const close = button("Close comment");
  const query = new URLSearchParams({
    project,
    model: source,
    mesh: source,
    renderer,
    placement: "1",
    handoff: "1",
    structural: "1",
  });
  const canvas = page.locator("canvas");
  const sample = (point) =>
    page.evaluate((point) => window.placementSample?.(point), point);
  async function expectParts(active, label, committedRevision) {
    try {
      await page.waitForFunction(
        ({
          parts,
          source,
          independent,
          independentPosition,
          active,
          renderer,
          committedRevision,
        }) => {
          const frame = window.reviewFrames?.at(-1);
          if (!frame) return false;
          const ownsMeshes = (id, count) => {
            const owners = frame.visibleModels.filter(
              (model) => model.id === id && model.meshCount > 0,
            );
            return count
              ? owners.length === 1 && owners[0].meshCount === count
              : owners.length === 0;
          };
          return (
            frame.backend === renderer &&
            (!active || frame.acknowledgedAfter) &&
            (!committedRevision ||
              (frame.revision === committedRevision && !frame.held)) &&
            frame.visibleModels.some(
              ({ id, meshCount, position }) =>
                id === independent &&
                meshCount === 1 &&
                position?.every(
                  (value, i) => Math.abs(value - independentPosition[i]) < 1e-6,
                ),
            ) &&
            ownsMeshes(source, active ? 0 : 2) &&
            parts.every(({ point, id }) => {
              const ids = window.placementSample?.(point)?.ids;
              return (
                ids?.[0] === (active ? id : source) &&
                (!active || !ids.includes(source))
              );
            }) &&
            parts.every(({ id }) => ownsMeshes(id, active ? 1 : 0))
          );
        },
        {
          parts,
          source,
          independent,
          independentPosition,
          active,
          renderer,
          committedRevision,
        },
      );
    } catch (error) {
      throw new Error(label, { cause: error });
    }
    if (!committedRevision) await marker.waitFor();
  }
  async function diagnostic() {
    return page.evaluate(
      (points) => ({
        frame: window.reviewFrames?.at(-1),
        hits: points.map((point) => window.placementSample?.(point)),
        controls: Array.from(
          document.querySelectorAll('[aria-label="Scene comparison"] button'),
          (el) => [
            el.textContent,
            el.disabled,
            el.getAttribute("aria-pressed"),
          ],
        ),
        conflict: document.body.innerText.match(/Conflict:[^\n]*/g) ?? [],
        tool: window.readPlacementTool?.(),
      }),
      parts.map(({ point }) => point),
    );
  }
  async function unchangedBeforeApply() {
    assert.deepEqual(
      writes,
      [],
      "comparison or placement dispatched a browser write",
    );
    for (const [path, body] of [
      [`${projectPath}/scene-objects`, sceneBody],
      [draftPath, draftBody],
      [otherDraftPath, otherDraftBody],
      [`${projectPath}/comment-pins`, pinBody],
    ]) {
      const response = await fetch(`${backend}${path}`, { headers: auth });
      assert.equal(response.status, 200);
      if (path.endsWith("/scene-objects"))
        assert.equal(response.headers.get("etag"), etag);
      assert.equal(
        await response.text(),
        body,
        `pre-Apply bytes changed: ${path}`,
      );
    }
  }
  try {
    await page.goto(
      `${origin}/scripts/scene-review-fixture/http.html?${query}`,
      { waitUntil: "commit" },
    );
    await page.waitForFunction(() => window.readReviewFrame, null, {
      timeout: 45000,
    });
    await marker.click({ timeout: 45000 });
    await before.and(page.locator("button:enabled")).waitFor();
    if (!guest) {
      await page.evaluate(async () => {
        await window.editor.ready();
        const pose = window.editor.getCamera();
        window.editor.setCamera({
          ...pose,
          position: [0, 0.9, 12],
          target: [0, 0.9, 0],
        });
        await window.editor.waitForFrame();
      });
    }
    const originalCanvas = await canvas.elementHandle();
    assert.equal(await after.getAttribute("aria-pressed"), "true");
    await expectParts(
      true,
      "default After must render the two derived children (not the original GLB)",
    );
    for (const { path, sha256 } of parts)
      assert.deepEqual(reads.get(path), { status: 200, digest: sha256 });
    if (guest) assert.equal(await apply.count(), 0);
    if (capture)
      await page.screenshot({
        path: join(capture, `${renderer}-${lane}-after.png`),
        animations: "disabled",
      });
    await before.click();
    await expectParts(
      false,
      "Before must render the two branches under the saved source ID",
    );
    assert.equal(await before.getAttribute("aria-pressed"), "true");
    assert.deepEqual(reads.get(sourcePath), {
      status: 200,
      digest: sourceHash,
    });
    assert.equal(
      await originalCanvas.evaluate(
        (el) => el === document.querySelector("canvas"),
      ),
      true,
    );
    if (capture)
      await page.screenshot({
        path: join(capture, `${renderer}-${lane}-before.png`),
        animations: "disabled",
      });
    if (guest) {
      assert.equal(await apply.count(), 0);
      assert.equal(await page.locator("textarea:visible").count(), 0);
      assert.equal(reads.get("/api/v1/auth/session")?.status, 401);
      assert.equal(reads.get(scoped)?.status, 200);
    } else if (lane === "after") {
      await after.click();
      await expectParts(
        true,
        "explicit After must restore both exact children",
      );
      await close.click();
      const blocked = await sample(parts[1].point);
      assert.ok(blocked?.onCanvas);
      assert.equal(blocked.ids[0], parts[1].id);
      await page.mouse.move(blocked.x, blocked.y);
      await page.keyboard.down("Control");
      // Let the actual desktop tool arm before clicking; the mesh must remain
      // drawn under the proposed (not canonical) placement ID while armed.
      await page.waitForFunction(
        (point) =>
          window.readPlacementTool?.() === "comment" &&
          window.placementSample?.(point)?.onCanvas,
        parts[1].point,
      );
      assert.equal((await sample(parts[1].point)).ids[0], parts[1].id);
      await page.mouse.click(blocked.x, blocked.y);
      assert.equal(
        await page.evaluate(() => window.readPlacementDraft()),
        null,
        "proposal-only part opened a saved comment draft",
      );
      const saved = await sample([0, 2.8, 0]);
      assert.ok(saved?.onCanvas);
      assert.equal(saved.ids[0], unchanged);
      await page.mouse.click(saved.x, saved.y);
      await page.keyboard.up("Control");
      await page.locator("textarea:visible").waitFor();
      assert.equal(
        await page.evaluate(
          () => window.readPlacementDraft()?.hit?.sceneObjectId,
        ),
        unchanged,
      );
      await close.click();
      await marker.click();
      await expectParts(
        true,
        "After retained across safe placement and cancel",
      );
    }
    await unchangedBeforeApply();
    if (!guest && !capture) {
      assert.equal(
        await (lane === "before" ? before : after).getAttribute("aria-pressed"),
        "true",
      );
      await apply.and(page.locator("button:enabled")).waitFor();
      allowApply = true;
      const [response] = await Promise.all([
        page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === applyPath &&
            response.request().method() === "POST",
        ),
        apply.click(),
      ]);
      assert.equal(response.status(), 200);
      const reviewed = Number(etag.slice(1, -1));
      assert.deepEqual(await response.json(), {
        revision,
        reviewed_scene_revision: reviewed,
        applied_scene_revision: reviewed + 1,
      });
      await expectParts(
        true,
        "applied parts must draw after the saved scene takes over",
        reviewed + 1,
      );
    }
    draining = true;
    await Promise.all([...pending]);
    assert.deepEqual(
      writes,
      !guest && !capture
        ? [
            {
              method: "POST",
              path: applyPath,
              etag,
              body: { proposal_id: config.proposalId, revision },
            },
          ]
        : [],
    );
    assert.deepEqual(
      guestPrivateReads,
      [],
      "guest attempted an editor metadata or proposal read",
    );
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        structural: lane,
        renderer,
        browser: browser.version(),
        viewport,
        capture: Boolean(capture),
        writes: writes.length,
      }),
    );
  } catch (error) {
    const observed = await diagnostic().catch(() => null);
    console.error(
      JSON.stringify({
        lane,
        source,
        independent,
        independentPosition,
        parts,
        observed,
        reads: [...reads],
        writes,
        errors,
      }),
    );
    throw error;
  } finally {
    draining = true;
    await Promise.allSettled([...pending]);
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.close();
  }
}
