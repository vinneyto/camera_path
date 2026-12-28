import assert from "node:assert/strict";

// The fixture code may come from the candidate, but the mounted Vite root,
// aliases, workspace links and viewport entrypoint are the requested exact frontend.
export async function verifyTimelineRollout({
  browser,
  origin,
  token,
  config,
}) {
  const {
    project,
    backend,
    frontendRoot,
    supportsAuthoring,
    values,
    stationary,
    create,
  } = config;
  const page = await browser.newPage({
    viewport: { width: 1100, height: 760 },
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(24000);
  const root = `/api/v1/projects/${project}`;
  const writes = [];
  const errors = [];
  const capabilities = [];
  const failed = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("requestfailed", (request) =>
    failed.push([request.url(), request.failure()?.errorText]),
  );
  page.on("response", (response) => {
    if (response.status() >= 400)
      failed.push([response.url(), response.status()]);
  });
  page.on("console", (message) => {
    if (message.type() === "error") console.error(message.text());
  });
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort("blockedbyclient");
    if (!url.pathname.startsWith("/api/v1/")) return route.continue();
    if (url.pathname === `${root}/events`) return route.abort();
    if (request.method() !== "GET") {
      assert.equal(create, true);
      assert.equal(request.method(), "POST");
      assert.equal(url.pathname, "/api/v1/projects");
      writes.push(request.postDataJSON());
    }
    const response = await route.fetch({
      url: `${backend}${url.pathname}${url.search}`,
      headers: {
        ...request.headers(),
        connection: "close",
        Authorization: `Bearer ${token}`,
      },
    });
    if (url.pathname === "/api/v1/capabilities/project-timeline")
      capabilities.push(response.status());
    return route.fulfill({ response });
  });
  try {
    const capabilityReply = !frontendRoot
      ? page.waitForResponse((response) =>
          response.url().endsWith("/api/v1/capabilities/project-timeline"),
        )
      : undefined;
    await page.goto(
      `${origin}/scripts/scene-review-fixture/http.html?project=${project}&trajectory=1&layout=desktop`,
      { waitUntil: "commit" },
    );
    await page.waitForFunction(
      () => window.readReviewFrame?.()?.backend === "webgl",
    );
    const view = page.getByRole("button", {
      name: "View from trajectory camera",
      exact: true,
    });
    await view.click();
    const scrub = page.getByRole("slider", { name: "Playback position" });
    const max = Number(await scrub.getAttribute("max"));
    const afterDraw = () =>
      page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
    const samples = [];
    for (const value of values) {
      // Playwright's range fill rejects some exact inverse-clock decimals.
      // Exercise the real DOM input/React handler without rounding the witness.
      await scrub.evaluate((input, seconds) => {
        input.valueAsNumber = seconds;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }, value);
      await page.waitForFunction(
        ({ value, predecessor }) => {
          const state = window.readReviewFrame().playback;
          return (
            Math.abs(
              value - (predecessor ? state.pathPosition : state.elapsed),
            ) < 1e-8
          );
        },
        { value, predecessor: !!frontendRoot },
      );
      await afterDraw();
      const { playback, camera, cameraMode } = await page.evaluate(() =>
        window.readReviewFrame(),
      );
      assert.equal(cameraMode, "trajectory");
      samples.push({ seconds: playback.elapsed, pose: camera });
    }
    if (stationary) {
      for (const sample of samples)
        assert.deepEqual(sample.pose, samples[0].pose);
    } else {
      assert.notDeepEqual(
        samples[0].pose.slice(0, 3),
        samples[1].pose.slice(0, 3),
      );
    }
    const settings = page.getByText("Timeline settings", { exact: true });
    await capabilityReply;
    if (supportsAuthoring) {
      await settings.waitFor();
    } else {
      assert.equal(await settings.count(), 0);
    }
    assert.deepEqual(writes, []);
    let created;
    if (create) {
      created = await page.evaluate(async () => {
        const source = "/packages/api/src/project/project-api.ts";
        const { projectApi } = await import(source);
        return (await projectApi.create("Mounted compatibility creation")).id;
      });
      assert.deepEqual(writes, [
        {
          name: "Mounted compatibility creation",
          ...(supportsAuthoring && { timeline_duration_seconds: 10 }),
        },
      ]);
    }
    assert.deepEqual(errors, []);
    if (!frontendRoot)
      assert.deepEqual(
        [...new Set(capabilities)],
        [supportsAuthoring ? 200 : 404],
      );
    console.log(
      `CP484_ROLLOUT=${JSON.stringify({ max, samples, capabilities, writes, created })}`,
    );
  } catch (error) {
    console.error("Timeline rollout fixture", {
      errors,
      capabilities,
      frontendRoot,
      stationary,
      failed: failed.slice(0, 20),
      page: await page
        .evaluate(() => ({
          href: location.href,
          text: document.body?.innerText.slice(0, 1000),
          scripts: [...document.scripts].map((script) => script.src),
          frame: window.readReviewFrame?.(),
        }))
        .catch(() => undefined),
    });
    throw error;
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.close();
  }
}
