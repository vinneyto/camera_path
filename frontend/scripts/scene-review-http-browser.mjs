import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { verifyComparison } from "./scene-review-fixture/verify-comparison.mjs";
import { holdPlaybackLidarBody } from "./scene-review-fixture/hold-playback-lidar-body.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { createServer } from "vite";

const config = JSON.parse(process.env.CP_REVIEW_HTTP_CONFIG);
const structural = config.structuralCase !== undefined;
const trajectory = config.trajectoryCase !== undefined;
const anchorReview = config.anchorCase !== undefined;
const appearanceReview =
  config.appearanceCases !== undefined ||
  config.appearanceConflict !== undefined;
assert.equal(
  process.env[
    trajectory
      ? "CP_TEST_TRAJECTORY_PREVIEW"
      : structural
        ? "CP_TEST_STRUCTURAL_PREVIEW"
        : anchorReview
          ? "CP_TEST_ANCHOR_PREVIEW"
          : appearanceReview
            ? "CP_TEST_VIEWPORT_APPEARANCE"
            : "CP_TEST_REVIEW_HTTP"
  ],
  "1",
);
const {
  project,
  nextProject,
  nextModel,
  pin,
  otherPin,
  otherModel,
  gaussianId,
  gaussianPath,
  replacementId,
  replacementPath,
  conflictPin,
  conflictModel,
  conflictDraft,
  prefix,
  model,
  asset,
  panoramaPath,
  meshAsset,
  meshPath,
  originalMeshPath,
  meshId,
  removed,
  untouched,
  backend,
  etag,
  revision,
  layout,
  side,
} = config;
const reviewedPayload = { proposal_id: config.proposalId, revision };
assert.equal(new URL(backend).hostname, "127.0.0.1");
const token = process.env.CP_REVIEW_HTTP_TOKEN;
assert.ok(token);
const headers = { Authorization: `Bearer ${token}` };
let editorHeaders = headers;
const projectPath = `/api/v1/projects/${project}`;
const scenePath = `${projectPath}/scene-objects`;
const discovery = `${projectPath}/comment-scene-diffs`;
const pinPath = (id) => `${projectPath}/comment-pins/${id}`;
const diffPath = (id) => `${pinPath(id)}/thread/scene-diff`;
const applyPath = `${diffPath(pin)}/apply`;
const renderer = process.env.CP_REVIEW_RENDERER ?? "webgl";
const submissionBody = Promise.withResolvers();
const holdSubmissionResponse = ["submission", "submission-mixed"].includes(
  config.trajectoryCase,
);
const playbackLidar = config.laggingLidar
  ? holdPlaybackLidarBody(backend, `${projectPath}/camera/lidar`)
  : null;
// Tile rendering under SwiftShader is substantially slower with a live PLY.
const compactGaussian = renderer === "webgpu" && Boolean(gaussianId);
const root =
  config.trajectoryCase === "timeline-rollout" && config.frontendRoot
    ? pathToFileURL(`${config.frontendRoot}/`)
    : new URL("../", import.meta.url);
const tsconfig = JSON.parse(
  await readFile(new URL("tsconfig.json", root), "utf8"),
);
const server = await createServer({
  configFile: false,
  root: fileURLToPath(root),
  ...(config.frontendRoot && {
    cacheDir: fileURLToPath(new URL(".timeline-rollout-vite/", root)),
    optimizeDeps: { entries: ["scripts/scene-review-fixture/http.html"] },
  }),
  plugins: holdSubmissionResponse
    ? [
        {
          name: "held-submission-response",
          configureServer({ middlewares }) {
            middlewares.use(async (req, res, next) => {
              if (
                req.method !== "GET" ||
                req.url !== `${scenePath}?submission=1`
              )
                return next();
              try {
                const response = await fetch(`${backend}${scenePath}`, {
                  headers,
                });
                assert.equal(response.status, 200);
                res.writeHead(200, {
                  "Content-Type": "application/json",
                  ETag: response.headers.get("etag"),
                });
                res.flushHeaders();
                await submissionBody.promise;
                res.end(await response.text());
              } catch (error) {
                next(error);
              }
            });
          },
        },
      ]
    : playbackLidar
      ? [playbackLidar.plugin]
      : [],
  css: { postcss: { plugins: [tailwind()] } },
  resolve: {
    alias: [
      {
        find: /^next\/link$/,
        replacement: fileURLToPath(
          new URL("scripts/scene-review-fixture/fixture-link.tsx", root),
        ),
      },
      {
        find: /^next\/navigation$/,
        replacement: fileURLToPath(
          new URL(
            "./scene-review-fixture/fixture-navigation.ts",
            import.meta.url,
          ),
        ),
      },
      ...Object.entries(tsconfig.compilerOptions.paths)
        .sort(([a], [b]) => b.length - a.length)
        .map(([key, [path]]) => ({
          find: new RegExp(`^${key.replace(/\*/g, "(.*)")}$`),
          replacement: fileURLToPath(new URL(path.replace(/\*/g, "$1"), root)),
        })),
    ],
  },
  server: {
    host: "127.0.0.1",
    port: 0,
    watch: null,
    proxy:
      config.trajectoryCase === "playback-only"
        ? { [`^${projectPath}/events$`]: backend }
        : undefined,
  },
});
const mobile = layout === "mobile";
const holdAsset = Promise.withResolvers();
const assetRequested = Promise.withResolvers();
const holdMesh = Promise.withResolvers();
const handoff = side?.startsWith("handoff");
const losesAck = side === "handoff-lost";
const holdSavedScene = Promise.withResolvers();
const savedSceneRequested = Promise.withResolvers();
const holdSavedMesh = Promise.withResolvers();
const savedMeshRequested = Promise.withResolvers();
const holdRecoveredMesh = Promise.withResolvers();
const holdManualMesh = Promise.withResolvers();
const duplicateGaussian = Promise.withResolvers();
const holdDuplicateGaussian = Promise.withResolvers();
const replacementRequested = Promise.withResolvers();
const failReplacement = Promise.withResolvers();
const canonicalDownloads = [];
const gaussianDownloads = [];
const replacementDownloads = [];
const renewedSceneReads = [];
const exhaustsRecovery = side === "handoff-asset-exhaustion";
const crossedPanoramaLease = side === "handoff-crossed-panorama-lease";
const assetRecovery =
  side === "handoff-asset-recovery" || exhaustsRecovery || crossedPanoramaLease;
const holdRenewedPanorama = Promise.withResolvers();
const crossedPanoramaReads = [];
const exhaustsPanorama = side === "handoff-panorama-exhaustion";
const panoramaRecovery =
  side === "handoff-panorama-recovery" || exhaustsPanorama;
const prefailedPanorama = side === "handoff-panorama-prefailed";
const nullPanoramaLease = side === "handoff-panorama-null-lease";
const unreadySavedPanorama = prefailedPanorama || nullPanoramaLease;
let nullLeaseReply = "missing";
const nullLeaseReads = [];
const panoramaDownloads = [];
const panoramaValidationReads = [];
const canonicalPanoramaGets = [];
const renewedPanoramaReads = [];
const prefailedSceneReads = [];
const panoramaReads = Array.from({ length: 3 }, () => ({
  requested: Promise.withResolvers(),
  release: Promise.withResolvers(),
}));
let replacementLease = "first";
const holdDiscovery = Promise.withResolvers();
const discoveryResponded = Promise.withResolvers();
const holdStaleRefresh = Promise.withResolvers();
const captureDir = process.env.CP_REVIEW_CAPTURE_DIR;
const capturePending = process.env.CP_REVIEW_CAPTURE_PENDING === "1";
assert.ok(!captureDir || side, "Capture requires a focused comparison case");
assert.ok(
  !capturePending || captureDir,
  "Pending capture requires a capture directory",
);
assert.ok(
  !captureDir ||
    !handoff ||
    (capturePending &&
      (side === "handoff" ||
        assetRecovery ||
        panoramaRecovery ||
        unreadySavedPanorama)),
  "Handoff capture requires explicit disposable Apply opt-in",
);
const captureTheme = process.env.CP_REVIEW_CAPTURE_THEME ?? "dark";
const heldApply = Promise.withResolvers();
const releaseApply = Promise.withResolvers();
const attempts = [];
const deletes = [];
const unexpectedWrites = [];
const proposalReads = [];
const errors = [];
const meshReads = [];
const assetPath = `/api/v1/library/${asset}`;
const meshAssetPath = `/api/v1/library/${meshAsset}`;
let issuedLease = 1;
let minimumLease = 1;
let stale = side ? !handoff && !captureDir : !mobile;
let dropRequest = !side && !mobile;
let dropResponse = !side && mobile;
let failReadback = false;
let failExactReceipt = false;
let interveningEtag = etag;
let captureHold;
let captureRequested;
let preflight;
let applyResponse;
let browser;

function send(method, path, body, tag) {
  return fetch(`${backend}${path}`, {
    method,
    headers: {
      ...headers,
      ...(tag && { "If-Match": tag }),
      ...(body && { "Content-Type": "application/json" }),
    },
    body: body && JSON.stringify(body),
  });
}

async function run() {
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({
    executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
    args: [
      "--enable-unsafe-swiftshader",
      "--use-angle=swiftshader",
      "--enable-unsafe-webgpu",
      "--use-vulkan=swiftshader",
      "--enable-features=Vulkan",
    ],
  });
  if (structural) {
    const { verifyStructuralReview } =
      await import("./scene-review-fixture/verify-structural-review.mjs");
    return verifyStructuralReview({ browser, origin, renderer, token, config });
  }
  if (trajectory) {
    if (config.trajectoryCase === "playback-only") {
      const { verifyPlaybackOnly } =
        await import("./scene-review-fixture/verify-playback-only.mjs");
      return verifyPlaybackOnly({
        browser,
        origin,
        token,
        config,
        playbackLidar,
      });
    }
    if (config.trajectoryCase === "timeline-rollout") {
      const { verifyTimelineRollout } =
        await import("./scene-review-fixture/verify-timeline-rollout.mjs");
      return verifyTimelineRollout({ browser, origin, token, config });
    }
    if (config.trajectoryCase === "timelines") {
      const { verifyTimelineReview } =
        await import("./scene-review-fixture/verify-timeline-review.mjs");
      return verifyTimelineReview({ browser, origin, token, config });
    }
    const { verifyTrajectoryReview } =
      await import("./scene-review-fixture/verify-trajectory-review.mjs");
    try {
      return await verifyTrajectoryReview({
        browser,
        origin,
        renderer,
        token,
        config,
        releaseSubmissionBody: submissionBody.resolve,
      });
    } finally {
      submissionBody.resolve();
    }
  }
  if (anchorReview) {
    const { verifyAnchorReview } =
      await import("./scene-review-fixture/verify-anchor-review.mjs");
    return verifyAnchorReview({ browser, origin, renderer, token, config });
  }
  if (appearanceReview) {
    const { verifyViewportAppearance } =
      await import("./scene-review-fixture/verify-viewport-appearance.mjs");
    return verifyViewportAppearance({
      browser,
      origin,
      renderer,
      token,
      config,
    });
  }
  const page = await browser.newPage({
    viewport: mobile
      ? { width: 393, height: 852 }
      : compactGaussian
        ? { width: 960, height: 560 }
        : { width: 1100, height: 680 },
    hasTouch: mobile,
    isMobile: mobile,
    deviceScaleFactor: 1,
  });
  if (side) {
    await page.addInitScript((theme) => {
      localStorage.setItem("camera-path-theme", theme);
    }, captureTheme);
  }
  page.setDefaultTimeout(compactGaussian ? 65000 : 25000);
  page.on("pageerror", (error) => {
    errors.push(error.message);
    console.error(error.message);
  });
  const proxy = async (route, authenticated) => {
    const request = route.request();
    const url = new URL(request.url());
    const { pathname: path } = url;
    if (path === panoramaPath) {
      assert.equal(request.method(), "GET");
      const lease = `${path}${url.search}`;
      // Discovery also fetches proposed PNG bytes to validate their format.
      // That GET can race the frame checkpoint, but isn't a texture transfer.
      const image = request.resourceType() === "image";
      if (image) panoramaDownloads.push(lease);
      else {
        assert.equal(request.resourceType(), "fetch");
        panoramaValidationReads.push(lease);
      }
      if (url.searchParams.has("review_panorama_renewed")) {
        await holdRenewedPanorama.promise;
        url.searchParams.delete("review_panorama_renewed");
      }
      if (
        (panoramaRecovery || unreadySavedPanorama) &&
        !url.searchParams.has("review_panorama_preview")
      ) {
        assert.equal(image, true, "fault the committed renderer image only");
        const index = canonicalPanoramaGets.push(lease) - 1;
        const read = panoramaReads[index];
        read?.requested.resolve();
        await read?.release.promise;
        if (
          (index === 0 && !nullPanoramaLease) ||
          (index === 1 && exhaustsPanorama)
        )
          return route.fulfill({
            status: 503,
            body: "Fixture: committed panorama unavailable",
          });
      }
      url.searchParams.delete("review_panorama_preview");
    }
    if (path === gaussianPath) {
      const lease = url.searchParams.get("review_gaussian_lease");
      gaussianDownloads.push(lease);
      if (lease) {
        duplicateGaussian.resolve();
        await holdDuplicateGaussian.promise;
      }
      url.searchParams.delete("review_gaussian_lease");
    }
    if (path === replacementPath) {
      const lease = url.searchParams.get("review_gaussian_lease");
      replacementDownloads.push(lease);
      if (lease === "first") {
        replacementRequested.resolve();
        await failReplacement.promise;
        return route.fulfill({
          status: 503,
          body: "Fixture: new PLY lease failed",
        });
      }
      url.searchParams.delete("review_gaussian_lease");
    }
    if (path === (handoff && !panoramaRecovery ? meshAssetPath : assetPath)) {
      assetRequested.resolve();
      await holdAsset.promise;
    }
    if (path === meshPath) {
      await holdMesh.promise;
      if (handoff && !url.searchParams.has("review_fixture_lease")) {
        savedMeshRequested.resolve();
        await holdSavedMesh.promise;
        if (nullPanoramaLease) canonicalDownloads.push(url.search);
        if (assetRecovery) {
          const lease = url.searchParams.get("review_canonical_lease");
          canonicalDownloads.push(lease);
          if (canonicalDownloads.length === 1)
            return route.fulfill({
              status: 503,
              body: "Transient committed GLB error",
            });
          await holdRecoveredMesh.promise;
          if (exhaustsRecovery && canonicalDownloads.length === 2)
            return route.fulfill({
              status: 503,
              body: "Fixture: automatic retry also failed",
            });
          if (exhaustsRecovery) await holdManualMesh.promise;
          url.searchParams.delete("review_canonical_lease");
        }
      } else if (!mobile) {
        const lease = Number(url.searchParams.get("review_fixture_lease"));
        meshReads.push(lease);
        if (lease < minimumLease) return route.fulfill({ status: 403 });
        url.searchParams.delete("review_fixture_lease");
      }
    }
    if (path === originalMeshPath && captureHold) {
      captureRequested.resolve();
      await captureHold.promise;
    }
    if (handoff && attempts[0]?.status === 200) {
      if (path === scenePath && request.method() === "GET") {
        savedSceneRequested.resolve();
        await holdSavedScene.promise;
      }
      if (path === discovery) await holdDiscovery.promise;
    }
    if (
      attempts[0]?.status === 409 &&
      request.method() === "GET" &&
      path.startsWith(`${projectPath}/`)
    )
      await holdStaleRefresh.promise;
    if (request.method() === "GET" && path.endsWith("/scene-diff"))
      proposalReads.push(path);
    if (
      failExactReceipt &&
      request.method() === "GET" &&
      path === diffPath(pin)
    ) {
      failExactReceipt = false;
      return route.fulfill({
        status: 500,
        json: { detail: "Fixture: receipt read unavailable" },
      });
    }
    const expire =
      failReadback && request.method() === "GET" && path === diffPath(pin);
    if (expire) {
      failReadback = false;
      editorHeaders = {};
    }
    if (request.method() !== "GET") {
      if (captureDir && !capturePending && !handoff) {
        unexpectedWrites.push([request.method(), path]);
        return route.abort("failed");
      } else if (
        request.method() === "DELETE" &&
        path === pinPath(conflictPin)
      ) {
        deletes.push(path);
      } else if (request.method() === "POST" && path === applyPath) {
        attempts.push({
          etag: request.headers()["if-match"],
          body: request.postDataJSON(),
        });
        if (side === "handoff-rejected") {
          heldApply.resolve();
          await releaseApply.promise;
          attempts.at(-1).status = 503;
          return route.fulfill({
            status: 503,
            json: { detail: "Fixture: Apply not dispatched upstream" },
          });
        }
        if (side && stale) {
          heldApply.resolve();
          await releaseApply.promise;
        }
        if (stale) {
          stale = false;
          const changed = await send(
            "PATCH",
            `${scenePath}/${model}`,
            { name: "Renamed independently" },
            etag,
          );
          assert.equal(changed.status, 200);
          interveningEtag = changed.headers.get("ETag");
        } else if (dropRequest) {
          dropRequest = false;
          return route.abort("failed");
        }
      } else {
        unexpectedWrites.push([request.method(), path]);
        return route.abort("failed");
      }
    }
    const response = await route.fetch({
      url: `${backend}${path}${url.search}`,
      headers: {
        ...request.headers(),
        // A held request may outlive the disposable server's idle socket.
        // Use a fresh upstream connection instead of retrying a mutation.
        connection: "close",
        ...(authenticated ? editorHeaders : {}),
      },
      maxRetries: 0,
    });
    if (expire) assert.equal(response.status(), 401);
    if (preflight && request.method() === "GET" && path === diffPath(pin)) {
      assert.equal(response.status(), 200);
      const { arrived, release } = preflight;
      preflight = undefined;
      arrived.resolve();
      await release.promise;
    }
    if (path === applyPath) {
      attempts.at(-1).status = response.status();
      if (applyResponse) {
        const { arrived, release } = applyResponse;
        applyResponse = undefined;
        arrived.resolve();
        await release.promise;
      }
      if (losesAck) {
        failExactReceipt = true;
        return route.abort("failed");
      }
      if (dropResponse) {
        dropResponse = false;
        failReadback = true;
        assert.equal(response.status(), 200);
        return route.abort("failed");
      }
    }
    if (response.headers()["content-type"]?.startsWith("application/json")) {
      let body = await response.text();
      let responseHeaders;
      if (nullPanoramaLease && path === scenePath && response.ok()) {
        const objects = JSON.parse(body);
        const skybox = objects.find(
          (object) => object.skybox && object.library_asset_id === asset,
        );
        assert.ok(skybox?.download_url);
        let tag = response.headers().etag;
        const mode = nullLeaseReply;
        if (mode === "missing") skybox.download_url = null;
        if (mode === "changed-object") skybox.name = "Wrong saved skybox";
        if (mode === "wrong-revision") {
          tag = `"${Number(tag.slice(1, -1)) + 1}"`;
          responseHeaders = { ...response.headers(), etag: tag };
        }
        nullLeaseReads.push({
          mode,
          tag,
          method: request.method(),
          lease:
            skybox.download_url &&
            new URL(skybox.download_url, backend).pathname,
        });
        body = JSON.stringify(objects);
      }
      if (path === scenePath && attempts[0]?.status === 200 && response.ok()) {
        const objects = JSON.parse(body);
        if (
          prefailedPanorama ||
          (panoramaRecovery && canonicalPanoramaGets.length)
        ) {
          const skybox = objects.find(
            (object) => object.skybox && object.library_asset_id === asset,
          );
          assert.ok(skybox);
          const lease = new URL(skybox.download_url, backend);
          (prefailedPanorama ? prefailedSceneReads : renewedPanoramaReads).push(
            [
              request.method(),
              response.headers().etag,
              `${lease.pathname}${lease.search}`,
            ],
          );
        }
        if (assetRecovery && canonicalDownloads.length > 0) {
          renewedSceneReads.push(response.headers().etag);
          const mesh = objects.find(({ id }) => id === meshId);
          const lease = new URL(mesh.download_url, backend);
          lease.searchParams.set("review_canonical_lease", "1");
          mesh.download_url = lease.href;
          if (crossedPanoramaLease) {
            const skybox = objects.find((object) => object.skybox);
            assert.equal(skybox.library_asset_id, asset);
            const renewed = new URL(skybox.download_url, backend);
            assert.equal(renewed.pathname, panoramaPath);
            renewed.searchParams.set("review_panorama_renewed", "1");
            crossedPanoramaReads.push(`${renewed.pathname}${renewed.search}`);
            skybox.download_url = renewed.href;
          }
        }
        if (gaussianId) {
          const gaussian = objects.find(
            ({ id, library_asset_id }) =>
              id === gaussianId || library_asset_id === replacementId,
          );
          if (gaussian) {
            const lease = new URL(gaussian.download_url, backend);
            lease.searchParams.set(
              "review_gaussian_lease",
              gaussian.library_asset_id === replacementId
                ? replacementLease
                : "2",
            );
            gaussian.download_url = lease.href;
          }
        }
        body = JSON.stringify(objects);
      }
      if (handoff && path === discovery && attempts[0]?.status === 200) {
        assert.deepEqual(
          JSON.parse(body).proposals.map(({ pin_id }) => pin_id),
          [otherPin],
        );
        discoveryResponded.resolve();
      }
      if (panoramaRecovery && path === assetPath && response.ok()) {
        const metadata = JSON.parse(body);
        const file = metadata.files.find(
          ({ id }) => id === metadata.primary_file_id,
        );
        const lease = new URL(file.download_url, backend);
        assert.equal(lease.pathname, panoramaPath);
        lease.searchParams.set("review_panorama_preview", "1");
        file.download_url = lease.href;
        body = JSON.stringify(metadata);
      }
      if (!mobile && path === meshAssetPath && response.ok()) {
        const metadata = JSON.parse(body);
        const file = metadata.files.find(
          ({ id }) => id === metadata.primary_file_id,
        );
        const leaseUrl = new URL(file.download_url, backend);
        assert.equal(leaseUrl.pathname, meshPath);
        leaseUrl.searchParams.set("review_fixture_lease", issuedLease);
        file.download_url = leaseUrl.href;
        body = JSON.stringify(metadata);
      }
      return route.fulfill({
        response,
        headers: responseHeaders,
        body: body.replaceAll(`${backend}/`, "/"),
      });
    }
    return route.fulfill({ response });
  };
  await page.route(`${origin}/api/v1/**`, (route) => proxy(route, true));
  const query = new URLSearchParams({ project, model, mesh: meshId, renderer });
  if (handoff) query.set("handoff", "");
  const url = `${origin}/scripts/scene-review-fixture/http.html?${query}`;
  const frame = () => page.evaluate(() => window.readReviewFrame());
  const expectFrame = (x, other, conflict, options) =>
    page.waitForFunction(
      ({ x, other, conflict, otherModel, conflictModel }) => {
        const observed = window.readReviewFrame?.();
        return (
          observed?.x === x &&
          observed.ids.includes(otherModel) === other &&
          observed.ids.includes(conflictModel) === conflict
        );
      },
      { x, other, conflict, otherModel, conflictModel },
      options,
    );
  const interact = (locator) => (mobile ? locator.tap() : locator.click());
  const button = (name) => page.getByRole("button", { name, exact: true });
  const primary = button("Open comment: Review this cube");
  const primaryDot = primary.locator("[data-comment-conflict]");
  const other = button("Open comment: Unrelated pin");
  const conflicted = button("Open comment: Conflicted pin");
  const dot = conflicted.locator("[data-comment-conflict]");
  const before = button("Before");
  const after = button("After");
  const apply = button("Apply changes");
  const retry = button("Retry refresh");
  const close = button(mobile ? "Close" : "Close comment");
  const ready = () => page.locator("button:enabled").and(apply).waitFor();
  const assertNoModal = async () => {
    // The existing mobile comment sheet is a nonmodal dialog, not a prompt.
    const dialog = page
      .getByRole("dialog")
      .and(page.locator(":not(.mobile-point-sheet)"));
    assert.equal(
      await page.getByRole("alertdialog").or(dialog).count(),
      0,
      "Apply changes must dispatch directly without opening a dialog",
    );
  };
  const save = async ({ key, rapid } = {}) => {
    await ready();
    if (rapid) {
      await apply.evaluate((button) => {
        // After the React root sees the trusted click but in the same event
        // turn, repeat the native activation before waiting for a render.
        function repeat(event) {
          if (!event.isTrusted || !button.contains(event.target)) return;
          document.removeEventListener("click", repeat);
          button.click();
          button.click();
        }
        document.addEventListener("click", repeat);
      });
    }
    if (key) {
      await apply.focus();
      await page.keyboard.press(key);
    } else await interact(apply);
    await assertNoModal();
  };
  const read = (path) => send("GET", path);

  await page.goto(url, { waitUntil: "commit", timeout: 90000 });
  await page.bringToFront();
  await expectFrame(0, false, false, {
    timeout: compactGaussian ? 80000 : 45000,
  });
  await page.waitForFunction(() => window.readReviewFrame().meshReady);
  const canvas = await page.locator("canvas").elementHandle();
  assert.equal((await frame()).backend, renderer);
  // Discovery starts without any thread being opened. Unresolved Library metadata prevents publishing a pair.
  await assetRequested.promise;
  assert.equal(await before.count(), 0);
  assert.deepEqual(proposalReads, []);
  if (side) {
    await interact(primary);
    await close.waitFor();
    assert.equal(await before.isDisabled(), true);
    assert.equal(await apply.count(), 0);
    await interact(close);
    assert.deepEqual(attempts, []);
  }
  if (prefailedPanorama) {
    await panoramaReads[0].requested.promise;
    const failed = page.waitForResponse(
      (response) => new URL(response.url()).pathname === panoramaPath,
    );
    panoramaReads[0].release.resolve();
    assert.equal((await failed).status(), 503);
    assert.deepEqual(attempts, []);
  }
  holdAsset.resolve();
  await expectFrame(1.4, true, false);
  if (handoff) {
    holdMesh.resolve();
    if (unreadySavedPanorama) {
      // The exact composition drew, but a failed saved asset cannot acknowledge
      // a complete After. Ordinary composed Apply does not require that ack.
      await page.waitForFunction(
        (id) =>
          window.reviewFrames.some(
            ({ x, visibleModels }) =>
              x === 1.4 &&
              visibleModels.some(
                ({ id: observed, meshCount }) =>
                  observed === id && meshCount > 0,
              ),
          ),
        meshId,
      );
      assert.equal((await frame()).acknowledgedAfter, false);
      assert.equal(canonicalPanoramaGets.length, nullPanoramaLease ? 0 : 1);
    } else {
      await page.waitForFunction(
        () => window.readReviewFrame().acknowledgedAfter,
      );
    }
    await interact(primary);
    await ready();
    const models = (entry, id) =>
      entry.visibleModels.filter((model) => model.id === id);
    if (gaussianId) {
      await page.waitForFunction(
        (id) =>
          window
            .readReviewFrame()
            .visibleModels.some(
              (model) => model.id === id && model.gaussianOwner,
            ),
        gaussianId,
      );
      assert.ok(gaussianDownloads.length > 0);
      assert.ok(gaussianDownloads.every((lease) => lease === null));
    }
    // Measure against the already attached owner, not renderer initialization.
    const healthyGaussianDownloads = [...gaussianDownloads];
    const visible = await frame();
    const previewPanoramaDownloads = [...panoramaDownloads];
    if (renderer === "webgl") {
      if (unreadySavedPanorama) assert.equal(visible.panorama, null);
      else {
        assert.ok(visible.panorama?.url.startsWith(panoramaPath));
        assert.equal(
          visible.panorama.url.includes("review_panorama_preview"),
          panoramaRecovery,
        );
      }
    }
    const previewOwner = models(visible, meshId)[0].owner;
    const mountedFrames = () => page.evaluate(() => window.reviewFrames);
    let start = (await mountedFrames()).length;
    async function sample(label, { expectedOwner, takeover = false } = {}) {
      const minimum =
        (await mountedFrames()).length + (compactGaussian ? 2 : 5);
      await page.waitForFunction(
        (minimum) => window.reviewFrames.length >= minimum,
        minimum,
      );
      const frames = (await mountedFrames()).slice(start);
      start += frames.length;
      let takenOver = false;
      let canonicalPanoramaOwner;
      for (const observed of frames) {
        const owner = models(observed, meshId)[0]?.owner;
        if (
          (crossedPanoramaLease || unreadySavedPanorama) &&
          takeover &&
          owner === previewOwner
        )
          assert.equal(
            observed.applyEnabled,
            false,
            "Apply unlocked before takeover drew",
          );
        // The frame callback can clear the store before React swaps the owners.
        // Compare what this frame drew, not when the handoff flag changed.
        if (renderer === "webgl") {
          if (unreadySavedPanorama) {
            // The recovered shared skybox can render before the GLB swaps,
            // but the successor must never draw without it.
            if (takeover && observed.panorama) {
              assert.equal(observed.panorama.url, canonicalPanoramaGets[0]);
              canonicalPanoramaOwner ??= observed.panorama.owner;
              assert.equal(observed.panorama.owner, canonicalPanoramaOwner);
            } else {
              assert.equal(observed.panorama, null);
              assert.equal(canonicalPanoramaOwner, undefined);
              assert.equal(owner, previewOwner);
            }
          } else if (!panoramaRecovery || !takeover || owner === previewOwner) {
            assert.equal(
              canonicalPanoramaOwner,
              undefined,
              "preview panorama revived",
            );
            assert.deepEqual(
              observed.panorama,
              visible.panorama,
              `${label}: preview or shared panorama changed`,
            );
          } else {
            assert.equal(
              observed.panorama?.url,
              canonicalPanoramaGets[0],
              `${label}: no committed panorama in frame`,
            );
            assert.notEqual(observed.panorama.owner, visible.panorama.owner);
            canonicalPanoramaOwner ??= observed.panorama.owner;
            assert.equal(observed.panorama.owner, canonicalPanoramaOwner);
          }
        }
        assert.equal(observed.x, 1.4, `${label}: applied move snapped back`);
        for (const id of [model, meshId, otherModel, untouched]) {
          const entry = models(observed, id);
          assert.equal(
            entry.length,
            1,
            `${label}: expected exactly one visible ${id}`,
          );
          assert.ok(
            entry[0].meshCount > 0,
            `${label}: visible owner has no attached mesh`,
          );
        }
        if (expectedOwner) assert.equal(owner, expectedOwner, label);
        if (takeover) {
          if (owner !== previewOwner) takenOver = true;
          else
            assert.equal(
              takenOver,
              false,
              "preview revived after canonical takeover",
            );
        }
        assert.equal(
          models(observed, model)[0].owner,
          models(visible, model)[0].owner,
        );
        assert.equal(
          models(observed, untouched)[0].owner,
          models(visible, untouched)[0].owner,
        );
        assert.equal(
          models(observed, otherModel)[0].owner,
          models(visible, otherModel)[0].owner,
        );
        if (gaussianId)
          assert.deepEqual(
            models(observed, gaussianId),
            models(visible, gaussianId),
            `${label}: renewal disturbed the unchanged visible Gaussian owner`,
          );
      }
      assert.equal(
        await canvas.evaluate(
          (node) => node === document.querySelector("canvas"),
        ),
        true,
      );
      return frames.at(-1);
    }
    const sampleHeld = (label) =>
      sample(label, { expectedOwner: previewOwner });
    if (captureDir)
      await page.screenshot({
        path: `${captureDir}/desktop-handoff-preview.png`,
      });
    if (side === "handoff-rejected") {
      await save();
      await heldApply.promise;
      assert.equal(
        (await sampleHeld("definitive rejection not yet delivered")).held,
        true,
      );
      releaseApply.resolve();
      await page
        .getByRole("alert")
        .filter({ hasText: "The proposal was not applied" })
        .waitFor();
      await ready();
      assert.equal(
        (await sampleHeld("ordinary draft restored after rejection")).held,
        false,
      );
      assert.deepEqual(attempts, [
        { etag, body: reviewedPayload, status: 503 },
      ]);
      assert.deepEqual(unexpectedWrites, []);
      assert.deepEqual(errors, []);
      return;
    }
    applyResponse = {
      arrived: Promise.withResolvers(),
      release: Promise.withResolvers(),
    };
    const response = applyResponse;
    await save();
    await response.arrived.promise;
    const committed = await read(scenePath);
    assert.equal(committed.status, 200);
    assert.notEqual(committed.headers.get("etag"), etag);
    assert.equal((await (await read(diffPath(pin))).json()).state, "applied");
    assert.equal(
      (await (await read(diffPath(otherPin))).json()).state,
      "draft",
    );
    assert.equal((await sampleHeld("POST ack and discovery held")).held, true);
    if (side === "handoff-project") {
      await page.evaluate((id) => window.switchReviewProject(id), nextProject);
      await page.waitForFunction(
        ({ nextProject, nextModel }) => {
          const observed = window.readReviewFrame();
          return (
            observed.project === nextProject &&
            observed.visibleModels.some(
              ({ id, meshCount }) => id === nextModel && meshCount > 0,
            )
          );
        },
        { nextProject, nextModel },
      );
      const start = (await mountedFrames()).length;
      const late = page.waitForResponse((response) =>
        response.url().endsWith(applyPath),
      );
      response.release.resolve();
      holdDiscovery.resolve();
      holdSavedScene.resolve();
      holdSavedMesh.resolve();
      assert.equal((await late).status(), 200);
      await page.waitForFunction(
        (minimum) => window.reviewFrames.length >= minimum,
        start + 6,
      );
      for (const observed of (await mountedFrames()).slice(start)) {
        assert.equal(observed.project, nextProject);
        assert.equal(observed.held, false);
        assert.deepEqual(
          observed.visibleModels.map(({ id }) => id),
          [nextModel],
        );
      }
      assert.equal(await retry.count(), 0);
      assert.deepEqual(attempts, [
        { etag, body: reviewedPayload, status: 200 },
      ]);
      assert.deepEqual(unexpectedWrites, []);
      assert.deepEqual(errors, []);
      return;
    }
    if (side === "handoff-switch") {
      const previous = await page.evaluate(() => window.readReviewSession());
      // The fixture API admits only one editor account. Exchange the browser
      // credential for guest access, then restore the editor in a new session.
      editorHeaders = {};
      await page.evaluate(() => window.refreshReviewSession());
      await page.waitForFunction(
        () =>
          window.readReviewSession() === null && !window.readReviewFrame().held,
      );
      const sessionSwitch = (await mountedFrames()).length;
      const late = page.waitForResponse((response) =>
        response.url().endsWith(applyPath),
      );
      response.release.resolve();
      holdDiscovery.resolve();
      holdSavedScene.resolve();
      holdSavedMesh.resolve();
      assert.equal((await late).status(), 200);
      await page.waitForFunction(
        ({ meshId, previewOwner }) =>
          window
            .readReviewFrame()
            .visibleModels.some(
              ({ id, owner, meshCount }) =>
                id === meshId && owner !== previewOwner && meshCount > 0,
            ),
        { meshId, previewOwner },
      );
      await page.waitForFunction(
        (minimum) => window.reviewFrames.length >= minimum,
        sessionSwitch + 6,
      );
      assert.equal(await retry.count(), 0);
      assert.ok(
        (await mountedFrames())
          .slice(sessionSwitch)
          .every(
            (observed) => !observed.ids.includes(otherModel) && !observed.held,
          ),
      );
      editorHeaders = {
        Authorization: `Bearer ${process.env.CP_REVIEW_HTTP_RESTORED_TOKEN}`,
      };
      await page.evaluate(() => window.refreshReviewSession());
      await page.waitForFunction(({ user_id, session_id }) => {
        const current = window.readReviewSession();
        return (
          current?.user_id === user_id && current.session_id !== session_id
        );
      }, previous);
      await retry.waitFor();
      await interact(retry);
      await page
        .getByText("Scene proposal applied.", { exact: true })
        .waitFor();
      const afterSwitch = (await mountedFrames()).slice(sessionSwitch);
      assert.ok(afterSwitch.length > 0);
      assert.ok(afterSwitch.every((observed) => !observed.held));
      assert.equal(await retry.count(), 0);
      assert.deepEqual(attempts, [
        { etag, body: reviewedPayload, status: 200 },
      ]);
      assert.deepEqual(unexpectedWrites, []);
      assert.deepEqual(errors, []);
      return;
    }
    if (!losesAck) {
      void page.evaluate(() => window.refreshReviewPins());
      holdDiscovery.resolve();
      await discoveryResponded.promise;
      await savedSceneRequested.promise;
      assert.equal(
        (await sampleHeld("real discovery retired proposal, project GET held"))
          .held,
        true,
      );
    }
    response.release.resolve();
    holdSavedScene.resolve();
    if (losesAck) {
      await retry.waitFor();
      assert.equal(
        (await sampleHeld("lost ack; receipt GET failed")).held,
        true,
      );
      const reads = proposalReads.length;
      await interact(retry);
      await page
        .getByText("Scene proposal applied.", { exact: true })
        .waitFor();
      assert.ok(proposalReads.length > reads);
      assert.equal(
        (
          await sampleHeld(
            "committed exact receipt and project GET ready, discovery held",
          )
        ).held,
        true,
      );
      holdDiscovery.resolve();
      await discoveryResponded.promise;
    }
    await savedMeshRequested.promise;
    const loading = await sampleHeld(
      "authoritative GET complete, committed GLB held",
    );
    assert.equal(loading.held, true);
    assert.equal(
      loading.meshOwners,
      2,
      "canonical loader has started without exposing a second owner",
    );
    let stagedOwner = loading.meshOwnerIds.find(
      (owner) => owner !== previewOwner,
    );
    assert.ok(stagedOwner);
    if (captureDir && !panoramaRecovery && !nullPanoramaLease)
      await page.screenshot({ path: `${captureDir}/desktop-handoff-held.png` });
    holdSavedMesh.resolve();
    if (assetRecovery) {
      try {
        await page.waitForRequest(
          (request) =>
            new URL(request.url()).searchParams.has("review_canonical_lease"),
          { timeout: 8000 },
        );
      } catch (error) {
        assert.fail(
          `Committed GLB did not retry after 503 (canonical downloads=${JSON.stringify(canonicalDownloads)}, fresh scene GETs=${renewedSceneReads.length}): ${error.message}`,
        );
      }
      assert.equal(
        (await sampleHeld("refreshed canonical GLB still held after 503")).held,
        true,
      );
      assert.deepEqual(canonicalDownloads, [null, "1"]);
      assert.deepEqual(renewedSceneReads, [committed.headers.get("etag")]);
      if (crossedPanoramaLease) {
        assert.equal(crossedPanoramaReads.length, 1);
        assert.notEqual(crossedPanoramaReads[0], visible.panorama?.url);
      }
      await interact(other);
      await apply.waitFor();
      assert.equal(await apply.isDisabled(), true);
      if (captureDir)
        await page.screenshot({
          path: `${captureDir}/desktop-handoff-recovering.png`,
        });
      holdRecoveredMesh.resolve();
      if (exhaustsRecovery) {
        const retryAssets = button("Retry assets");
        await retryAssets.waitFor();
        assert.equal(
          (await sampleHeld("automatic retry exhausted")).held,
          true,
        );
        assert.deepEqual(canonicalDownloads, [null, "1"]);
        assert.equal(renewedSceneReads.length, 1);
        assert.equal(await apply.isDisabled(), true);
        const manuallyRequested = page.waitForRequest((request) =>
          new URL(request.url()).searchParams.has("review_canonical_lease"),
        );
        await interact(retryAssets);
        await manuallyRequested;
        assert.equal(
          (await sampleHeld("explicit read-only retry held")).held,
          true,
        );
        assert.deepEqual(
          canonicalDownloads,
          [null, "1", "1"],
          "explicit recovery must also retry an unchanged lease",
        );
        assert.deepEqual(
          renewedSceneReads,
          Array(2).fill(committed.headers.get("etag")),
        );
        holdManualMesh.resolve();
        await retryAssets.waitFor({ state: "hidden" });
      }
      console.log(
        `${side}/${renderer}: failed and renewed canonical GLB GET leases ${JSON.stringify(canonicalDownloads)}; scene rereads ${renewedSceneReads.length}`,
      );
    }
    if (nullPanoramaLease) {
      const retryAssets = button("Retry assets");
      const committedTag = committed.headers.get("etag");
      await retryAssets.waitFor();
      assert.equal(
        (await sampleHeld("automatic retry still has no lease")).held,
        true,
      );
      assert.ok(
        nullLeaseReads.filter(
          ({ tag, lease }) => tag === committedTag && lease === null,
        ).length >= 2,
        "both authoritative readback and automatic revalidation must lack the lease",
      );
      // The top-center handoff notice can cover the old panel's close button.
      if (await close.isVisible()) await close.press("Enter");
      await other.press("Enter");
      await apply.waitFor();
      assert.equal(await apply.isDisabled(), true);
      assert.deepEqual(canonicalPanoramaGets, []);
      if (captureDir)
        await page.screenshot({
          path: `${captureDir}/desktop-handoff-held.png`,
        });
      const retryWith = async (mode, tag) => {
        const start = nullLeaseReads.length;
        nullLeaseReply = mode;
        const read = page.waitForResponse(
          (response) => new URL(response.url()).pathname === scenePath,
        );
        await interact(retryAssets);
        assert.equal((await read).status(), 200);
        assert.deepEqual(nullLeaseReads.slice(start), [
          { mode, tag, method: "GET", lease: panoramaPath },
        ]);
        return start;
      };
      for (const [mode, tag] of [
        ["changed-object", committedTag],
        ["wrong-revision", `"${Number(committedTag.slice(1, -1)) + 1}"`],
      ]) {
        const start = await retryWith(mode, tag);
        await retryAssets.waitFor();
        const rejected = await sampleHeld(`reject ${mode}`);
        assert.equal(rejected.held, true);
        assert.equal(rejected.revision, Number(committedTag.slice(1, -1)));
        assert.equal(await apply.isDisabled(), true);
        assert.deepEqual(canonicalPanoramaGets, []);
        assert.equal(nullLeaseReads.length, start + 1, "no recovery loop");
      }
      const start = await retryWith("recovered", committedTag);
      const requested = await Promise.race([
        panoramaReads[0].requested.promise.then(() => true),
        sleep(12000, false, { ref: false }),
      ]);
      assert.ok(
        requested,
        `same-revision recovered lease did not start an image GET (committed ETag ${committedTag}; Apply POSTs=${attempts.length}, image GETs=${canonicalPanoramaGets.length}, unrelated Apply disabled=${await apply.isDisabled()})`,
      );
      const preparing = await sampleHeld("recovered image bytes held");
      assert.equal(preparing.held, true);
      assert.equal(preparing.meshOwners, 2);
      // Availability invalidates ordinary review and rebuilds the successor.
      // The newly staged owner, not the retired one, must draw at takeover.
      stagedOwner = preparing.meshOwnerIds.find(
        (owner) => owner !== previewOwner,
      );
      assert.ok(stagedOwner);
      assert.equal(await apply.isDisabled(), true, "a URL is not readiness");
      assert.equal(nullLeaseReads.length, start + 1, "no recovery loop");
      if (captureDir)
        await page.screenshot({
          path: `${captureDir}/desktop-handoff-recovering.png`,
        });
      panoramaReads[0].release.resolve();
    }
    if (panoramaRecovery || prefailedPanorama) {
      const retryAssets = button("Retry assets");
      const assertRecovery = (count) => {
        assert.deepEqual(
          canonicalPanoramaGets,
          Array(count + 1).fill(canonicalPanoramaGets[0]),
        );
        assert.deepEqual(
          renewedPanoramaReads,
          Array.from({ length: count }, () => [
            "GET",
            committed.headers.get("etag"),
            canonicalPanoramaGets[0],
          ]),
        );
        assert.deepEqual(attempts, [
          { etag, body: reviewedPayload, status: 200 },
        ]);
        assert.deepEqual(unexpectedWrites, []);
      };
      const untilRequested = async (index) => {
        const requested = await Promise.race([
          panoramaReads[index].requested.promise.then(() => true),
          sleep(12000, false, { ref: false }),
        ]);
        assert.ok(
          requested,
          `Committed panorama GET ${index + 1} did not start (downloads=${canonicalPanoramaGets.length}, committed scene reads=${prefailedSceneReads.length + renewedPanoramaReads.length}, Retry assets visible=${await retryAssets.isVisible()}, Apply POSTs=${attempts.length})`,
        );
      };
      if (!prefailedPanorama) {
        await untilRequested(0);
        assert.equal(
          (await sampleHeld("first committed panorama GET held")).held,
          true,
        );
        if (captureDir)
          await page.screenshot({
            path: `${captureDir}/desktop-handoff-held.png`,
          });
        panoramaReads[0].release.resolve();
      }
      await untilRequested(1);
      assert.equal(
        (await sampleHeld("same-URL panorama retry held after 503")).held,
        true,
      );
      if (prefailedPanorama) {
        assert.deepEqual(
          canonicalPanoramaGets,
          Array(2).fill(canonicalPanoramaGets[0]),
        );
        assert.deepEqual(attempts, [
          { etag, body: reviewedPayload, status: 200 },
        ]);
      } else assertRecovery(1);
      if (await close.isVisible()) await interact(close);
      await interact(other);
      await apply.waitFor();
      assert.equal(await apply.isDisabled(), true);
      if (captureDir)
        await page.screenshot({
          path: `${captureDir}/desktop-handoff-recovering.png`,
        });
      panoramaReads[1].release.resolve();
      if (exhaustsPanorama) {
        await retryAssets.waitFor();
        assert.equal(
          (await sampleHeld("automatic panorama retry exhausted")).held,
          true,
        );
        assert.equal(await apply.isDisabled(), true);
        assertRecovery(1);
        await interact(retryAssets);
        await untilRequested(2);
        assert.equal(
          (await sampleHeld("explicit same-URL panorama retry held")).held,
          true,
        );
        assertRecovery(2);
        panoramaReads[2].release.resolve();
      }
    }
    const takeover = page.waitForFunction(
      ({ meshId, previewOwner }) =>
        window
          .readReviewFrame()
          .visibleModels.some(
            ({ id, owner, meshCount }) =>
              id === meshId && owner !== previewOwner && meshCount > 0,
          ),
      { meshId, previewOwner },
    );
    await Promise.race([
      takeover,
      duplicateGaussian.promise.then(() => {
        assert.fail(
          "An unchanged PLY renewal started an extra download before canonical takeover",
        );
      }),
    ]);
    if (crossedPanoramaLease) {
      const observed = await frame();
      console.log(
        `${side}/${renderer}: GLB retry released while any renewed PNG is held: ${panoramaDownloads.length - previewPanoramaDownloads.length} extra PNG GETs, panorama=${JSON.stringify(observed.panorama)}, unrelated Apply disabled=${await apply.isDisabled()}, Apply POSTs=${attempts.length}`,
      );
    }
    const final = await sample("canonical takeover", { takeover: true });
    assert.equal(models(final, meshId)[0].owner, stagedOwner);
    assert.equal(final.meshOwners, 1);
    assert.equal(final.held, false);
    assert.deepEqual(
      panoramaDownloads,
      unreadySavedPanorama
        ? canonicalPanoramaGets
        : [...previewPanoramaDownloads, ...canonicalPanoramaGets],
      "no panorama reload or duplicate takeover request",
    );
    if (nullPanoramaLease) {
      assert.deepEqual(canonicalPanoramaGets, [panoramaPath]);
      assert.deepEqual(panoramaValidationReads, []);
      assert.ok(
        canonicalDownloads.length >= 1 &&
          canonicalDownloads.length <= 2 &&
          canonicalDownloads.every((query) => query === ""),
        "only the original and the recomposed successor may stage the saved GLB",
      );
      assert.equal(await button("Retry assets").count(), 0);
      console.log(
        `${side}/${renderer}: rejected changed object and wrong ETag; exact committed ETag restored null lease, one panorama image GET, ${canonicalDownloads.length} staged GLB GET(s), one Apply POST and canonical takeover`,
      );
    }
    if (prefailedPanorama) {
      assert.equal(canonicalPanoramaGets.length, 2);
      assert.deepEqual(panoramaValidationReads, []);
      assert.equal(await button("Retry assets").count(), 0);
      assert.ok(prefailedSceneReads.length >= 2);
      assert.deepEqual(
        prefailedSceneReads,
        Array.from({ length: prefailedSceneReads.length }, () => [
          "GET",
          committed.headers.get("etag"),
          canonicalPanoramaGets[0],
        ]),
      );
      console.log(
        `${side}/${renderer}: saved PNG failed before Apply; two identical image GETs, ${prefailedSceneReads.length} committed scene GETs, one Apply POST and canonical takeover`,
      );
    }
    if (crossedPanoramaLease) {
      assert.deepEqual(
        panoramaValidationReads,
        [],
        "no other panorama transfer",
      );
      assert.equal(
        previewPanoramaDownloads.length,
        1,
        "one ordinary panorama load",
      );
    }
    if (panoramaRecovery) {
      const retryCount = exhaustsPanorama ? 2 : 1;
      assert.equal(canonicalPanoramaGets.length, retryCount + 1);
      assert.equal(renewedPanoramaReads.length, retryCount);
      assert.equal(await button("Retry assets").count(), 0);
      assert.equal(previewPanoramaDownloads.length, 1);
      assert.ok(panoramaValidationReads.length > 0);
      assert.ok(
        panoramaValidationReads.every(
          (lease) => lease === previewPanoramaDownloads[0],
        ),
      );
      console.log(
        `${side}/${renderer}: one preview texture GET and ${panoramaValidationReads.length} separate validation GET(s); ${retryCount + 1} texture GETs for the identical committed panorama URL, ${retryCount} same-revision scene rereads, one Apply POST and canonical takeover`,
      );
    }
    if (assetRecovery)
      assert.deepEqual(
        canonicalDownloads,
        exhaustsRecovery ? [null, "1", "1"] : [null, "1"],
        "takeover must not remount and fetch the committed file again",
      );
    if (gaussianId)
      assert.deepEqual(
        gaussianDownloads,
        healthyGaussianDownloads,
        "same-file PLY renewed without any second transfer",
      );
    if (
      assetRecovery ||
      gaussianId ||
      panoramaRecovery ||
      unreadySavedPanorama
    ) {
      if (gaussianId) {
        // The narrow software-GPU viewport can put the unrelated pin behind
        // the former thread. Dismiss that thread through the real control.
        if (await close.isVisible()) await interact(close);
        await interact(other);
      }
      await ready();
      console.log(
        `${side}/${renderer}: one visible owner per model across takeover, unrelated Apply eligible`,
      );
    }
    if (gaussianId) {
      // Positive control: replace the placement through independent saved
      // scene CRUD. Its failed first lease must not poison the new owner.
      const removed = await send(
        "DELETE",
        `${scenePath}/${gaussianId}`,
        undefined,
        committed.headers.get("etag"),
      );
      assert.equal(removed.status, 204);
      const changed = await send(
        "POST",
        scenePath,
        { library_asset_id: replacementId, position: [0, -0.3, 0] },
        removed.headers.get("etag"),
      );
      assert.equal(changed.status, 201);
      const replacementPlacement = (await changed.json()).id;
      const firstFailed = page.waitForResponse(
        (response) => new URL(response.url()).pathname === replacementPath,
      );
      await page.evaluate(() => window.refreshReviewCanonical());
      await replacementRequested.promise;
      await page.waitForFunction(
        (id) =>
          !window
            .readReviewFrame()
            .visibleModels.some(
              (model) => model.id === id && model.gaussianOwner,
            ),
        gaussianId,
      );
      replacementLease = "fresh";
      await page.evaluate(() => window.refreshReviewCanonical());
      await page.evaluate(async () => {
        for (let frame = 0; frame < 5; frame++)
          await new Promise(requestAnimationFrame);
      });
      assert.deepEqual(
        replacementDownloads,
        ["first"],
        "Renewing an in-flight lease must not start another transfer yet",
      );
      failReplacement.resolve();
      assert.equal((await firstFailed).status(), 503);
      await page.waitForFunction(
        ({ id, oldOwner }) =>
          window
            .readReviewFrame()
            .visibleModels.some(
              (model) =>
                model.id === id &&
                model.gaussianOwner &&
                model.gaussianOwner !== oldOwner,
            ),
        {
          id: replacementPlacement,
          oldOwner: models(visible, gaussianId)[0].gaussianOwner,
        },
      );
      const observedReplacement = await frame();
      assert.deepEqual(models(observedReplacement, gaussianId), []);
      const afterReplacement = models(
        observedReplacement,
        replacementPlacement,
      );
      assert.equal(afterReplacement.length, 1);
      assert.notEqual(
        afterReplacement[0].owner,
        models(visible, gaussianId)[0].owner,
      );
      assert.deepEqual(gaussianDownloads, healthyGaussianDownloads);
      assert.deepEqual(replacementDownloads, ["first", "fresh"]);
      console.log(
        `${side}/${renderer}: true replacement loaded only on its renewed lease after a failed first transfer`,
      );
    }
    if (captureDir)
      await page.screenshot({
        path: `${captureDir}/desktop-handoff-takeover.png`,
      });
    assert.deepEqual(attempts, [{ etag, body: reviewedPayload, status: 200 }]);
    assert.deepEqual(unexpectedWrites, []);
    assert.deepEqual(errors, []);
    return;
  }
  if (side) {
    await verifyComparison({
      page,
      browser,
      layout,
      mobile,
      side,
      renderer,
      captureDir,
      capturePending,
      captureTheme,
      primary,
      primaryDot,
      other,
      before,
      after,
      apply,
      assertNoModal,
      canvas,
      interact,
      ready,
      save,
      frame,
      expectFrame,
      read,
      scenePath,
      diffPath,
      pin,
      model,
      etag,
      revision,
      proposalReads,
      attempts,
      deletes,
      unexpectedWrites,
      errors,
      holdMesh,
      heldApply,
      releaseApply,
      holdStaleRefresh,
      readInterveningEtag: () => interveningEtag,
      holdApplyResponse: () =>
        (applyResponse = {
          arrived: Promise.withResolvers(),
          release: Promise.withResolvers(),
        }),
      holdPreflight: () =>
        (preflight = {
          arrived: Promise.withResolvers(),
          release: Promise.withResolvers(),
        }),
    });
    return;
  }
  await dot.waitFor();
  assert.equal(await before.count(), 0);

  // Keep the regressions independent so a stale pose cannot mask an early
  // pixel copy or a missing surface handler.
  const problems = [];
  async function check(name, run) {
    try {
      await run();
      console.log(`${layout}: ${name} passed`);
    } catch (error) {
      problems.push(`${name}: ${error.message}`);
    }
  }
  if (!mobile) {
    const requestPixels = () =>
      page.evaluate(() => {
        window.captureOutcome = null;
        window.copiedScene = null;
        const prototype = CanvasRenderingContext2D.prototype;
        const draw = prototype.drawImage;
        prototype.drawImage = function (source, ...args) {
          if (source === document.querySelector("canvas"))
            window.copiedScene = window.readReviewFrame();
          return draw.apply(this, [source, ...args]);
        };
        void window.editor
          .capture()
          .then(
            ({ png }) => {
              window.captureOutcome = png.startsWith("data:image/png;base64,")
                ? "png"
                : "invalid";
            },
            ({ message }) => {
              window.captureOutcome = message;
            },
          )
          .finally(() => {
            prototype.drawImage = draw;
          });
      });
    await check("default After advances viewport metadata", async () => {
      const observed = await page.evaluate(async () => {
        const editor = window.editor;
        const start = await editor.ready();
        const saved = editor.getCamera();
        try {
          editor.setCamera({
            ...saved,
            position: [1, 2, 5],
            target: [0, 0, 0],
          });
          const next = await editor.waitForFrame();
          return { start, next, visible: window.readReviewFrame() };
        } finally {
          editor.setCamera(saved);
        }
      });
      assert.equal(observed.visible.x, 1.4);
      assert.ok(observed.next.sequence > observed.start.sequence);
      assert.notDeepEqual(
        observed.next.sceneView.view_matrix,
        observed.start.sceneView.view_matrix,
      );
      assert.deepEqual(
        observed.next.sceneView.view_matrix,
        observed.visible.viewMatrix,
      );
    });
    await check("canonical capture waits for its own GLB", async () => {
      holdMesh.resolve();
      await page.waitForFunction(() => window.readReviewFrame().meshReady);
      captureHold = Promise.withResolvers();
      captureRequested = Promise.withResolvers();
      try {
        await requestPixels();
        await Promise.race([
          captureRequested.promise,
          page.waitForFunction(() => window.captureOutcome !== null),
        ]);
        await page.evaluate(async () => {
          for (let frame = 0; frame < 5; frame++)
            await new Promise(requestAnimationFrame);
        });
        assert.deepEqual(
          await page.evaluate(() => ({
            outcome: window.captureOutcome,
            x: window.readReviewFrame().x,
            meshReady: window.readReviewFrame().meshReady,
          })),
          { outcome: null, x: 0, meshReady: false },
          "must not copy the unloaded canonical frame",
        );
      } finally {
        captureHold.resolve();
        captureHold = undefined;
      }
      await page.waitForFunction(() => window.captureOutcome !== null);
      assert.equal(await page.evaluate(() => window.captureOutcome), "png");
      const copied = await page.evaluate(() => window.copiedScene);
      assert.equal(copied.x, 0);
      assert.equal(copied.meshReady, true);
      assert.equal(copied.ids.includes(otherModel), false);
      await expectFrame(1.4, true, false);
    });
    await check(
      "a missing canonical frame times out and restores After",
      async () => {
        captureHold = Promise.withResolvers();
        captureRequested = Promise.withResolvers();
        try {
          await requestPixels();
          await Promise.race([
            captureRequested.promise,
            page.waitForFunction(() => window.captureOutcome !== null),
          ]);
          await page.waitForFunction(
            () => window.captureOutcome !== null,
            undefined,
            { timeout: 8000 },
          );
          assert.deepEqual(
            await page.evaluate(() => ({
              outcome: window.captureOutcome,
              copied: window.copiedScene,
            })),
            { outcome: "Could not capture the scene frame.", copied: null },
          );
          await expectFrame(1.4, true, false);
        } finally {
          captureHold.resolve();
          captureHold = undefined;
        }
      },
    );
    await check(
      "untouched placement remains transformable; replaced placement is fenced",
      async () => {
        await page.evaluate(
          ({ untouched, meshId }) => {
            const editor = window.editor;
            let unsafe;
            window.selectReviewObject(meshId);
            try {
              unsafe = editor.beginTransform(meshId);
            } catch (error) {
              if (!String(error).includes("visible, loaded geometry"))
                throw error;
            }
            if (unsafe) {
              unsafe.cancel();
              throw new Error("Replacement geometry entered a canonical edit");
            }
            window.selectReviewObject(untouched);
            try {
              const draft = editor.beginTransform(untouched);
              draft.preview({ position: [3.2, 0, 0] });
              draft.cancel();
            } finally {
              window.selectReviewObject(null);
            }
          },
          { untouched, meshId },
        );
        await expectFrame(1.4, true, false);
      },
    );
  } else {
    await check(
      "touch long-press still picks the reindexed untouched cube",
      async () => {
        const saved = await page.evaluate(async () => {
          const editor = window.editor;
          const saved = editor.getCamera();
          editor.setCamera({
            ...saved,
            position: [3, 0, 6],
            target: [3, 0, 0],
          });
          await editor.waitForFrame();
          return saved;
        });
        const viewport = await canvas.boundingBox();
        const session = await page.context().newCDPSession(page);
        try {
          await session.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [
              {
                x: viewport.x + viewport.width / 2,
                y: viewport.y + viewport.height / 2,
              },
            ],
          });
          await page
            .getByRole("dialog")
            .getByRole("textbox")
            .waitFor({ timeout: 2500 });
          assert.deepEqual(
            await page.evaluate(() => {
              const point = window.readReviewMobilePoint();
              return [point?.kind, point?.modelId];
            }),
            ["surface", untouched],
          );
        } finally {
          await session.send("Input.dispatchTouchEvent", {
            type: "touchEnd",
            touchPoints: [],
          });
          await session.detach();
          if (await close.count()) await interact(close);
          await page.evaluate((pose) => window.editor.setCamera(pose), saved);
        }
      },
    );
  }
  assert.deepEqual(problems, []);

  if (mobile) await interact(primary);
  else {
    await primary.focus();
    await primary.press("Enter");
  }
  await before.waitFor();
  await apply.waitFor();
  const comparison = page.getByRole("group", { name: "Scene comparison" });
  const sheet = page.getByRole("dialog", { name: "Comment pin" });
  const timeline = page.locator("[data-project-timeline]");
  await page
    .getByRole("slider", { name: "Playback position" })
    .waitFor({ state: "attached" });
  if (mobile) await sheet.waitFor();
  const checkGeometry = async () => {
    if (mobile) {
      // Measure the settled dock, not the sheet sliding in from below the
      // viewport or the old comparison position before ResizeObserver fires.
      await page.waitForFunction(() => {
        const sheet = document.querySelector(".mobile-point-sheet");
        const controls = document.querySelector(
          '[aria-label="Scene comparison"]',
        );
        const timeline = document.querySelector("[data-project-timeline]");
        if (!sheet || !controls || !timeline) return false;
        const dock = sheet.getBoundingClientRect();
        const gap =
          Math.min(dock.top, timeline.getBoundingClientRect().top) -
          controls.getBoundingClientRect().bottom;
        return (
          Math.abs(dock.bottom - document.documentElement.clientHeight) < 1 &&
          Math.abs(gap - 12) < 1
        );
      });
    }
    assert.equal(await comparison.count(), 1);
    assert.equal(
      await comparison.evaluate((el) => !!el.closest("[role=dialog]")),
      false,
    );
    const bounds = await comparison.boundingBox();
    const track = await timeline.boundingBox();
    const view = await canvas.boundingBox();
    const sheetBounds = mobile ? await sheet.boundingBox() : null;
    assert.ok(track.height > 0);
    assert.ok(
      Math.abs(bounds.x + bounds.width / 2 - (view.x + view.width / 2)) <= 1,
    );
    assert.ok(
      bounds.y + bounds.height + 8 <= track.y,
      JSON.stringify({ bounds, track }),
    );
    if (mobile) {
      assert.ok(sheetBounds);
      assert.ok(
        bounds.y + bounds.height + 8 <= sheetBounds.y,
        JSON.stringify({ bounds, sheetBounds }),
      );
    }
    for (const control of [before, after]) {
      assert.equal(
        await control.evaluate((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          return el.contains(
            document.elementFromPoint(x + width / 2, y + height / 2),
          );
        }),
        true,
      );
    }
    console.log(
      `${layout}: comparison=${JSON.stringify(bounds)}; timeline=${JSON.stringify(track)}; sheet=${JSON.stringify(sheetBounds)}`,
    );
  };
  await checkGeometry();
  if (mobile) {
    await page.setViewportSize({ width: 393, height: 620 });
    await checkGeometry();
    await page.setViewportSize({ width: 393, height: 852 });
    await checkGeometry();
  }
  assert.equal(await after.getAttribute("aria-pressed"), "true");
  if (mobile) assert.equal((await frame()).meshReady, false);
  holdMesh.resolve();
  await ready();
  if (!mobile) {
    async function renew(lease) {
      issuedLease = lease;
      let readLease = false;
      const observed = page.waitForResponse((response) => {
        const path = new URL(response.url()).pathname;
        if (path === meshAssetPath) readLease = true;
        return readLease && path === discovery;
      });
      await page.evaluate(() => window.refreshReviewPins());
      assert.equal(await (await observed).finished(), null);
      await page.evaluate(() => new Promise(requestAnimationFrame));
    }
    const remount = () =>
      page.evaluate(async () => {
        await window.editor.capture();
      });
    const beforeRenewal = [...meshReads];
    assert.ok(beforeRenewal.length > 0);
    assert.ok(beforeRenewal.every((lease) => lease === 1));
    await renew(2);
    await ready();
    await assertNoModal();
    assert.deepEqual(meshReads, beforeRenewal);
    minimumLease = 2;
    const restored = page.waitForRequest(
      (request) => new URL(request.url()).pathname === meshPath,
    );
    await remount();
    assert.equal(
      new URL((await restored).url()).searchParams.get("review_fixture_lease"),
      "2",
    );
    await ready();
    assert.deepEqual(meshReads.slice(beforeRenewal.length), [2]);

    minimumLease = 3;
    await remount();
    await primaryDot.waitFor();
    assert.equal(await apply.isDisabled(), true);
    const failed = [...meshReads];
    assert.equal(failed.at(-1), 2);
    await renew(2);
    assert.deepEqual(meshReads, failed);
    await renew(3);
    await ready();
    await page.waitForFunction(() => window.readReviewFrame().meshReady);
    await primaryDot.waitFor({ state: "detached" });
    assert.deepEqual(meshReads.slice(failed.length), [3]);
    assert.deepEqual(attempts, []);
    assert.deepEqual(unexpectedWrites, []);
    minimumLease = 0;
    console.log(
      "desktop: same-file lease renewal kept Apply eligible, used the fresh URL on remount, and recovered from a 403 via pin invalidation with zero writes",
    );
  }
  const afterImage = await canvas.screenshot();
  const camera = (await frame()).camera;
  if (mobile) await interact(before);
  else {
    await before.focus();
    await before.press("Enter");
    assert.equal(
      await before.evaluate((el) => el === document.activeElement),
      true,
    );
  }
  await expectFrame(0, true, false);
  assert.equal(await apply.isEnabled(), true);
  assert.deepEqual((await frame()).camera, camera);
  assert.notDeepEqual(await canvas.screenshot(), afterImage);
  await interact(after);
  await expectFrame(1.4, true, false);
  assert.equal(
    await canvas.evaluate((el) => el === document.querySelector("canvas")),
    true,
  );
  await interact(before);
  await expectFrame(0, true, false);
  await interact(close);
  await expectFrame(1.4, true, false);
  await interact(other);
  await interact(before);
  await expectFrame(1.4, false, false);
  await interact(close);
  await expectFrame(1.4, true, false);
  await interact(conflicted);
  await page.getByText(/^Conflict: Operation 2/i).waitFor();
  assert.equal(await before.isDisabled(), true);
  assert.equal(await apply.isDisabled(), true);
  await interact(close);
  assert.deepEqual(attempts, []);
  assert.deepEqual(deletes, []);
  assert.deepEqual(unexpectedWrites, []);
  const canonical = await read(scenePath);
  assert.equal(canonical.headers.get("etag"), etag);
  assert.deepEqual(
    (await canonical.json()).map(({ id, position }) => [id, position]),
    [
      [removed, [0, 0, 0]],
      [model, [0, 0, 0]],
      [meshId, [-2, 0, 0]],
      [untouched, [3, 0, 0]],
    ],
  );
  assert.equal((await (await read(diffPath(pin))).json()).state, "draft");

  // Proposal-only replacement at the same scene revision: real read refresh,
  // no arbitrary canonical rewrite and no permanently sticky conflict marker.
  const replaced = await send("PUT", diffPath(conflictPin), {
    revision: conflictDraft,
    operations: [prefix],
  });
  assert.equal(replaced.status, 200);
  assert.equal((await read(scenePath)).headers.get("etag"), etag);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expectFrame(1.4, true, true);
  await dot.waitFor({ state: "detached" });
  await interact(primary);
  await save();
  if (mobile) {
    await page.waitForFunction(() => window.readReviewSession() === null);
    await retry.waitFor({ state: "hidden" });
    assert.deepEqual(attempts, [{ etag, body: reviewedPayload, status: 200 }]);
    assert.equal((await (await read(diffPath(pin))).json()).state, "applied");
    const restored = process.env.CP_REVIEW_HTTP_RESTORED_TOKEN;
    assert.ok(restored && restored !== token);
    const readsBeforeRetry = proposalReads.length;
    editorHeaders = { Authorization: `Bearer ${restored}` };
    await page.evaluate(() => window.refreshReviewSession());
    await retry.waitFor();
    assert.equal(proposalReads.length, readsBeforeRetry);
    await interact(retry);
    await page.getByText("Scene proposal applied.", { exact: true }).waitFor();
    assert.equal(proposalReads.length, readsBeforeRetry + 1);
  } else {
    const rejected = page
      .getByRole("alert")
      .filter({ hasText: /Conflict:.*not applied/i });
    await rejected.waitFor();
    await primaryDot.waitFor({ state: "attached" });
    assert.equal(await apply.isDisabled(), true);
    assert.deepEqual(attempts, [{ etag, body: reviewedPayload, status: 409 }]);
    assert.equal(
      (await (await read(scenePath)).json()).find(({ id }) => id === model)
        .position[0],
      0,
    );
    holdStaleRefresh.resolve();
    await page.waitForFunction(
      (tag) => window.readReviewFrame().revision === Number(tag.slice(1, -1)),
      interveningEtag,
    );
    await ready();
    await primaryDot.waitFor({ state: "detached" });
    assert.equal(await rejected.count(), 0);
    assert.deepEqual(attempts, [{ etag, body: reviewedPayload, status: 409 }]);
    console.log(
      "desktop: real 409 prompt and red dot present for the rejected pair, clear on eligible refresh with no additional POST",
    );
    await save();
    await retry.waitFor();
    assert.deepEqual(attempts.at(-1), {
      etag: interveningEtag,
      body: reviewedPayload,
    });
    await interact(retry);
    await retry.waitFor();
    assert.equal(attempts.length, 2);
    assert.equal(await apply.isDisabled(), true);
    const changed = await send(
      "PATCH",
      `${scenePath}/${model}`,
      { name: "Renamed after the dropped request" },
      interveningEtag,
    );
    assert.equal(changed.status, 200);
    interveningEtag = changed.headers.get("ETag");
    await interact(retry);
    await page
      .getByText("The proposal was not applied. Start a fresh review.", {
        exact: true,
      })
      .waitFor();
    assert.equal(attempts.length, 2);
    await save();
    await page.getByText("Scene proposal applied.", { exact: true }).waitFor();
  }
  assert.equal(attempts.length, mobile ? 1 : 3);
  assert.deepEqual(attempts.at(-1), {
    etag: interveningEtag,
    body: reviewedPayload,
    status: 200,
  });
  await primary.waitFor({ state: "detached" });
  // Close the original sheet if the applied pin was intentionally retained as selected.
  if (await close.isVisible()) await interact(close);
  await interact(conflicted);
  const remove = button(mobile ? "Delete comment pin" : "Delete comment");
  await interact(remove);
  if (mobile)
    await interact(
      page
        .getByRole("alertdialog")
        .getByRole("button", { name: "Delete comment pin" }),
    );
  await conflicted.waitFor({ state: "detached" });
  await expectFrame(1.4, true, false);
  assert.deepEqual(deletes, [pinPath(conflictPin)]);
  assert.equal((await read(diffPath(conflictPin))).status, 404);
  assert.equal((await (await read(diffPath(otherPin))).json()).state, "draft");
  await page.reload({ waitUntil: "commit" });
  await expectFrame(1.4, true, false);
  assert.equal(await primary.count(), 0);
  assert.equal(await conflicted.count(), 0);
  assert.deepEqual(unexpectedWrites, []);
  assert.deepEqual(errors, []);
  if (!mobile) {
    const guest = await browser.newPage({
      viewport: { width: 1100, height: 680 },
    });
    const privateReads = [];
    await guest.route(`${origin}/api/v1/**`, (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === discovery || path.endsWith("/scene-diff"))
        privateReads.push(path);
      return proxy(route, false);
    });
    await guest.goto(url, { waitUntil: "commit" });
    await guest
      .getByRole("button", { name: "Open comment: Unrelated pin" })
      .click();
    await guest
      .locator("aside")
      .getByText("Unrelated pin", { exact: true })
      .waitFor();
    assert.equal(
      await guest.getByRole("group", { name: "Scene comparison" }).count(),
      0,
    );
    assert.equal(
      await guest.getByRole("button", { name: "Delete comment" }).count(),
      0,
    );
    assert.equal(
      await guest.getByRole("button", { name: "Apply changes" }).count(),
      0,
    );
    assert.equal(
      (await guest.evaluate(() => window.readReviewFrame())).ids.includes(
        otherModel,
      ),
      false,
    );
    assert.deepEqual(privateReads, []);
  }
  console.log(
    `${layout}/${renderer}: composed default, exact pin toggles, skipped conflict and recovery, one committed Apply, pending deletion and reload`,
  );
}

try {
  await run();
} finally {
  holdAsset.resolve();
  holdMesh.resolve();
  for (const read of panoramaReads) read.release.resolve();
  holdRenewedPanorama.resolve();
  holdRecoveredMesh.resolve();
  holdManualMesh.resolve();
  holdDuplicateGaussian.resolve();
  failReplacement.resolve();
  holdStaleRefresh.resolve();
  releaseApply.resolve();
  for (const context of browser?.contexts() ?? []) {
    for (const page of context.pages())
      await page.unrouteAll({ behavior: "ignoreErrors" });
  }
  await browser?.close();
  await server.close();
}
