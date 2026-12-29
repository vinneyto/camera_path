import assert from "node:assert/strict";

// A fresh mounted editor reads the specific save from disposable HTTP/SQLite.
// This lane never supplies tracks, poses, pick results, or pixels to the app.
export async function verifyPersistedVisibility(page, origin, config) {
  const { backend, project, group, target, control, etag, hideTime, showTime } =
    config;
  assert.equal(new URL(backend).hostname, "127.0.0.1");
  const token = process.env.CP_VISIBILITY_BROWSER_TOKEN;
  assert.ok(token);
  const root = `/api/v1/projects/${project}`;
  const compiledPath = `${root}/trajectory/compiled`;
  const scenePath = `${root}/scene-objects`;
  const reads = [];
  const unexpected = [];
  const excludedReads = [];
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort("blockedbyclient");
    if (!url.pathname.startsWith("/api/v1/")) return route.continue();
    // The editable viewport discovers its placement catalog even in this
    // primitive-only scene. It is not a project-scoped visibility dependency.
    if (request.method() === "GET" && url.pathname === "/api/v1/library") {
      excludedReads.push(url.pathname);
      return route.abort("blockedbyclient");
    }
    if (
      request.method() !== "GET" ||
      (url.pathname !== "/api/v1/auth/session" &&
        url.pathname !== root &&
        !url.pathname.startsWith(`${root}/`))
    ) {
      unexpected.push([request.method(), url.pathname]);
      return route.abort();
    }
    const response = await route.fetch({
      url: `${backend}${url.pathname}${url.search}`,
      headers: { ...request.headers(), Authorization: `Bearer ${token}` },
      maxRedirects: 0,
      maxRetries: 0,
    });
    const read = {
      path: url.pathname,
      status: response.status(),
      etag: response.headers().etag,
    };
    if (url.pathname === compiledPath && response.ok())
      read.track = (await response.json()).timeline.visibility_tracks.find(
        (track) => track.target.id === group,
      );
    reads.push(read);
    return route.fulfill({ response });
  });
  const url = `${origin}/scripts/timeline-visibility-fixture/?${new URLSearchParams({ project, group })}`;
  await page.goto(url, { waitUntil: "commit" });
  const revision = Number(JSON.parse(etag));
  const timeTolerance = 0.001;
  async function seek(elapsed, visible) {
    await page.evaluate(
      (value) => window.visibilityFixture.seek(value),
      elapsed,
    );
    await page.waitForFunction(
      ({ elapsed, expected, revision, control }) => {
        const frame = window.visibilityFixture?.snapshot();
        return (
          frame?.elapsed === elapsed &&
          frame.revision === revision &&
          frame.picks.target === expected &&
          frame.picks.control === control
        );
      },
      { elapsed, expected: visible ? target : null, revision, control },
      { timeout: 15_000 },
    );
    const frame = await page.evaluate(() =>
      window.visibilityFixture.snapshot(),
    );
    const { picks, pixels, group, renderer } = frame;
    assert.equal(renderer, "webgl");
    assert.equal(picks.child, null);
    return { elapsed, group, picks, pixels };
  }
  await page
    .waitForFunction(
      () => window.visibilityFixture?.snapshot().revision != null,
      undefined,
      { timeout: 65_000 },
    )
    .catch((error) => {
      console.error("Viewport bootstrap reads:", reads);
      throw error;
    });
  const before = await seek(hideTime - timeTolerance, true);
  const hidden = await seek(hideTime, false);
  const beforeShow = await seek(showTime - timeTolerance, false);
  const shown = await seek(showTime, true);
  const backwardHidden = await seek(hideTime, false);
  const backward = await seek(hideTime - timeTolerance, true);
  await page.waitForFunction(
    () => window.editor?.getStatus().state === "ready",
  );
  const canonicalError = await page.evaluate(() =>
    window.editor.capture().then(
      () => null,
      (error) => error.message,
    ),
  );
  assert.match(canonicalError, /canonical capture is unavailable/i);
  assert.deepEqual(backward, before);
  assert.deepEqual(backwardHidden, hidden);
  assert.equal(before.group, null);
  assert.equal(hidden.group, false);
  assert.equal(beforeShow.group, false);
  assert.equal(shown.group, true);
  assert.ok(before.pixels.target[0] > before.pixels.target[2] + 30);
  assert.ok(before.pixels.control[2] > before.pixels.control[0] + 30);
  assert.deepEqual(hidden.pixels.target, before.pixels.child);
  assert.deepEqual(hidden.pixels.control, before.pixels.control);
  assert.deepEqual(beforeShow.pixels, hidden.pixels);
  assert.deepEqual(shown.pixels, before.pixels);
  for (const path of [root, scenePath, compiledPath])
    assert.ok(
      reads.some(
        (read) =>
          read.path === path && read.status === 200 && read.etag === etag,
      ),
      path,
    );
  const tracks = reads
    .filter((read) => read.path === compiledPath)
    .map(({ track }) => track);
  assert.ok(
    tracks.some(
      (track) =>
        track?.target.kind === "group" &&
        track.keys.some(
          (key) => key.time_seconds === hideTime && key.value === false,
        ) &&
        track.keys.some(
          (key) => key.time_seconds === showTime && key.value === true,
        ),
    ),
  );
  assert.deepEqual(unexpected, []);
  return {
    etag,
    before,
    hidden,
    beforeShow,
    shown,
    backwardHidden,
    backward,
    canonicalError,
    writes: unexpected.length,
    excludedReads,
  };
}
