import assert from "node:assert/strict";
import { chromium } from "playwright";
import { PerspectiveCamera, Vector3 } from "three";

const origin = process.env.CP_EDITOR_ORIGIN;
const project = process.env.CP_EDITOR_PROJECT;
const other = process.env.CP_EDITOR_OTHER;
const landmark = process.env.CP_EDITOR_LANDMARK;
const foreign = process.env.CP_EDITOR_FOREIGN;
const renderer = process.env.CP_EDITOR_RENDERER;
const verifyWebGpu = process.env.CP_EDITOR_VERIFY_WEBGPU === "1";
const revision = Number(process.env.CP_EDITOR_REVISION);
const route = (id) => `${origin}/projects/${id}`;
const projectApi = `${origin}/api/v1/projects/${project}`;
const browser = await chromium.launch({
  executablePath: process.env.CP_EDITOR_CHROMIUM_PATH || undefined,
  args: [
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    ...(renderer === "webgpu" || verifyWebGpu
      ? [
          "--enable-unsafe-webgpu",
          "--use-vulkan=swiftshader",
          "--enable-features=Vulkan",
        ]
      : []),
  ],
});
const editorCookie = {
  url: origin,
  name: "camera-path-session",
  value: process.env.CP_EDITOR_TOKEN,
  httpOnly: true,
};
async function contextFor(webGpu, mobile = false) {
  const context = await browser.newContext({
    viewport: mobile
      ? { width: 390, height: 844 }
      : { width: 1100, height: 720 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  await context.addInitScript((webGpu) => {
    localStorage.setItem(
      "camera-path-editor-settings",
      JSON.stringify({
        webgpu_tile_renderer: webGpu,
        show_grid: false,
        gaussian_dpr: "1x",
      }),
    );
  }, webGpu);
  return context;
}
async function verifyLandmark(
  page,
  pose,
  previousSequence,
  backend = renderer,
) {
  const result = await page.evaluate(async (pose) => {
    window.editor.setCamera(pose);
    const next = await window.editor.waitForFrame();
    const { png, ...frame } = await window.editor.capture();
    const image = new Image();
    image.src = png;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    const rgba = context.getImageData(0, 0, image.width, image.height).data;
    let x = 0,
      y = 0,
      count = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      if (
        rgba[i] > 65 &&
        rgba[i] > 2 * rgba[i + 1] &&
        rgba[i] > 2 * rgba[i + 2] &&
        rgba[i + 3] > 200
      ) {
        const index = i / 4;
        x += index % image.width;
        y += Math.floor(index / image.width);
        count++;
      }
    }
    return {
      next,
      frame,
      pose: window.editor.getCamera(),
      count,
      x: x / count,
      y: y / count,
      width: image.width,
      height: image.height,
    };
  }, pose);
  assert.equal(result.frame.renderer, backend);
  assert.equal(
    result.frame.sceneView.ndc_depth,
    backend === "webgpu" ? "zero_to_one" : "minus_one_to_one",
  );
  assert.ok(
    result.next.sequence > previousSequence &&
      result.frame.sequence > result.next.sequence,
  );
  const expectedCamera = new PerspectiveCamera(
    pose.fov,
    1,
    pose.near,
    pose.far,
  );
  expectedCamera.position.fromArray(pose.position);
  expectedCamera.lookAt(new Vector3(...pose.target));
  expectedCamera.updateMatrixWorld();
  for (const { sceneView } of [result.next, result.frame]) {
    assert.ok(
      sceneView.view_matrix.every(
        (v, i) =>
          Math.abs(v - expectedCamera.matrixWorldInverse.elements[i]) < 1e-8,
      ),
    );
  }
  assert.ok(
    result.pose.position.every((v, i) => Math.abs(v - pose.position[i]) < 1e-8),
  );
  assert.deepEqual(result.pose.target, pose.target);
  for (const field of ["fov", "zoom", "near", "far"])
    assert.equal(result.pose[field], pose[field]);
  assert.equal(result.width, result.frame.pixelWidth);
  assert.equal(result.height, result.frame.pixelHeight);
  assert.ok(
    result.count > 500,
    "Red cube missing from actual editor canvas pixels",
  );
  // Use the real projection (including timeline offset), but an independently
  // built view. The center of the near red cube face is at world z = +0.5.
  expectedCamera.projectionMatrix.fromArray(
    result.frame.sceneView.projection_matrix,
  );
  const point = new Vector3(0, 0, 0.5).project(expectedCamera);
  const expectedX = ((point.x + 1) * result.width) / 2;
  const expectedY = ((1 - point.y) * result.height) / 2;
  assert.ok(
    Math.abs(result.x - expectedX) < 14 && Math.abs(result.y - expectedY) < 14,
    `Red landmark at ${result.x},${result.y}; expected ${expectedX},${expectedY}`,
  );
  console.log(
    `${backend}: red pixels ${result.count}, centroid ${result.x.toFixed(2)},${result.y.toFixed(2)}, expected ${expectedX.toFixed(2)},${expectedY.toFixed(2)}`,
  );
  return result;
}

try {
  const context = await contextFor(renderer === "webgpu");
  await context.addCookies([editorCookie]);
  const page = await context.newPage();
  const projectWrites = [];
  page.on("request", (request) => {
    if (
      request.url().startsWith(`${projectApi}/`) &&
      ["POST", "PUT", "PATCH", "DELETE"].includes(request.method())
    )
      projectWrites.push(new URL(request.url()).pathname);
  });
  page.on("pageerror", (error) =>
    console.error("editor page error:", error.message),
  );
  page.setDefaultTimeout(90_000);
  await page.goto(route(project), { timeout: 240_000 });
  await page.waitForFunction(
    () => window.editor?.getStatus().canEdit,
    undefined,
    { timeout: 120_000 },
  );
  await page.waitForFunction(
    () => window.editor?.getStatus().state === "ready",
    undefined,
    { timeout: 120_000 },
  );
  const ready = await page.evaluate(() => window.editor.ready());
  assert.equal(ready.renderer, renderer);
  assert.equal(await page.evaluate(() => typeof window.scene), "undefined");
  const pose = {
    position: [0, 0, 5],
    target: [0, 0, 0],
    fov: 36,
    zoom: 1.2,
    near: 0.1,
    far: 100,
  };
  const first = await verifyLandmark(page, pose, ready.sequence);
  const cubePoint = {
    x: (first.x / first.width) * first.frame.sceneView.css_width,
    y: (first.y / first.height) * first.frame.sceneView.css_height,
  };
  const pickedCube = { kind: "selectable", id: landmark };
  assert.deepEqual(
    await page.evaluate((point) => window.editor.pick(point), cubePoint),
    pickedCube,
  );
  assert.equal(
    await page.evaluate(() => window.editor.pick({ x: -1, y: 0 })),
    null,
  );
  const chat = page.getByRole("textbox", {
    name: "Message to trajectory agent",
  });
  assert.equal(await chat.inputValue(), "");
  assert.deepEqual(
    await page.evaluate((point) => window.editor.selectAt(point), cubePoint),
    pickedCube,
  );
  await page.waitForFunction(() =>
    document
      .querySelector('[aria-label="Message to trajectory agent"]')
      ?.value?.startsWith("@"),
  );
  await page.evaluate(() => window.editor.clearSelection());
  const second = await verifyLandmark(
    page,
    { ...pose, position: [0.85, 0, 5], target: [0.85, 0, 0] },
    first.frame.sequence,
  );
  assert.ok(first.x - second.x > 75, "Camera change did not move the landmark");
  const note = page.locator("[data-scene-text-label]").filter({
    hasText: "Recording landmark",
  });
  await note.waitFor();
  const originalCanvas = await page
    .locator("[data-scene-input-surface] canvas")
    .elementHandle();
  const originalPose = await page.evaluate(() => window.editor.getCamera());
  await page.evaluate(() => {
    const portal = document.createElement("div");
    portal.id = "recording-test-notification";
    portal.setAttribute("role", "status");
    portal.textContent = "Application notification";
    document.body.append(portal);
    const controls = document.createElement("button");
    controls.id = "recording-test-scene-control";
    controls.setAttribute("data-recording-editor-overlay", "");
    controls.textContent = "Manual inspection control";
    document
      .querySelector("[data-scene-input-surface] canvas")
      .parentNode.append(controls);
    window.setProjectRecordingMode(true);
  });
  await page.waitForFunction(() => {
    const canvas = document.querySelector("[data-project-recording] canvas");
    const bounds = canvas?.getBoundingClientRect();
    return (
      bounds?.x === 0 &&
      bounds.y === 0 &&
      Math.abs(bounds.width - innerWidth) < 1 &&
      Math.abs(bounds.height - innerHeight) < 1
    );
  });
  await chat.waitFor({ state: "hidden" });
  await page
    .locator("#recording-test-notification")
    .waitFor({ state: "hidden" });
  await page
    .locator("#recording-test-scene-control")
    .waitFor({ state: "hidden" });
  await note.waitFor();
  const boundsBeforeMove = await note.boundingBox();
  assert.deepEqual(
    await page.evaluate(() => window.editor.getCamera()),
    originalPose,
  );
  await page.evaluate(async (pose) => {
    window.editor.setCamera(pose);
    await window.editor.waitForFrame();
  }, pose);
  const boundsAfterMove = await note.boundingBox();
  assert.ok(Math.abs(boundsBeforeMove.x - boundsAfterMove.x) > 40);
  const recordedPose = await page.evaluate(() => window.editor.getCamera());
  await page.evaluate(() => window.setProjectRecordingMode(false));
  await chat.waitFor();
  await page.locator("#recording-test-scene-control").waitFor();
  assert.equal(
    await originalCanvas.evaluate((canvas) => canvas.isConnected),
    true,
  );
  assert.deepEqual(
    await page.evaluate(() => window.editor.getCamera()),
    recordedPose,
  );
  await page.evaluate(() => {
    document.querySelector("#recording-test-notification").remove();
    document.querySelector("#recording-test-scene-control").remove();
  });
  const reset = await page.evaluate(async () => {
    window.editor.resetCamera();
    await window.editor.waitForFrame();
    return window.editor.getCamera();
  });
  assert.ok(reset.position.every((v, i) => Math.abs(v - [4, 3, 6][i]) < 1e-8));
  assert.deepEqual(reset.target, [0, 0, 0]);
  assert.equal(reset.zoom, 1);
  assert.equal(reset.near, 0.01);
  assert.equal(reset.far, 100);
  assert.equal(reset.fov, 42);
  await assert.rejects(
    page.evaluate(
      (pose) => window.editor.setCamera({ ...pose, position: [0, 3, 0] }),
      pose,
    ),
    /invalid orbit camera/i,
  );
  assert.equal(
    (await (await page.request.get(projectApi)).json()).revision,
    revision,
  );
  await assert.rejects(
    page.evaluate(
      (id) =>
        window.editor.openCommentDraft({
          position: [0, 0, 0.5],
          sceneObjectId: id,
        }),
      foreign,
    ),
    /placement ID/,
  );
  await page.evaluate(() =>
    window.editor.openCommentDraft({ position: [0, 0, 0.5] }),
  );
  await page.getByRole("heading", { name: "New comment" }).waitFor();
  await page.locator("span[data-scene-marker]").waitFor();
  await page
    .getByRole("button", { name: "Close comment", exact: true })
    .click();
  await page
    .getByRole("heading", { name: "New comment" })
    .waitFor({ state: "hidden" });
  await page.evaluate(
    (id) =>
      window.editor.openCommentDraft({
        position: [0, 0, 0.5],
        sceneObjectId: id,
      }),
    landmark,
  );
  await page.getByRole("heading", { name: "New comment" }).waitFor();
  await assert.rejects(
    page.evaluate(() =>
      window.editor.openCommentDraft({ position: [1, 0, 0] }),
    ),
    /close the current comment/i,
  );
  assert.equal(
    (await (await page.request.get(projectApi)).json()).revision,
    revision,
  );
  const input = page.getByRole("textbox", { name: "Comment message" });
  await input.fill("Disposable automation comment");
  await assert.rejects(
    page.evaluate(() => window.editor.clearSelection()),
    /close the current comment/i,
  );
  assert.equal(await input.inputValue(), "Disposable automation comment");
  assert.deepEqual(projectWrites, []);
  await page.getByRole("button", { name: "Screenshot", exact: true }).click();
  await page.getByRole("group", { name: "Screenshot controls" }).waitFor();
  const response = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url() === `${projectApi}/comment-pins/thread`,
  );
  await page.getByRole("button", { name: "Send comment", exact: true }).click();
  const sent = await response;
  assert.equal(sent.status(), 201);
  assert.deepEqual(projectWrites, [
    new URL(`${projectApi}/comment-pins/thread`).pathname,
  ]);
  assert.equal(sent.request().headers()["if-match"], `"${revision}"`);
  await page.getByRole("heading", { name: "Comment thread" }).waitFor();
  await page.getByRole("button", { name: "Open scene annotation" }).click();
  const lightbox = page.getByRole("dialog", { name: "Scene annotation" });
  await lightbox.waitFor();
  assert.equal(await lightbox.evaluate((node) => node.matches(":modal")), true);
  const beforeDrag = await page.evaluate(() => window.editor.getCamera());
  await page.evaluate(() => window.setProjectRecordingMode(true));
  await lightbox.waitFor({ state: "detached" });
  const recordingCanvas = page.locator("[data-project-recording] canvas");
  await recordingCanvas.waitFor();
  const rect = await recordingCanvas.boundingBox();
  await page.mouse.move(rect.x + rect.width * 0.3, rect.y + rect.height * 0.4);
  await page.mouse.down();
  await page.mouse.move(
    rect.x + rect.width * 0.48,
    rect.y + rect.height * 0.45,
    { steps: 12 },
  );
  await page.mouse.up();
  await page.waitForFunction(
    (position) =>
      window.editor
        .getCamera()
        .position.some(
          (coordinate, i) => Math.abs(coordinate - position[i]) > 0.01,
        ),
    beforeDrag.position,
  );
  await page.evaluate(() => window.setProjectRecordingMode(false));
  await lightbox.waitFor();
  assert.equal(await lightbox.evaluate((node) => node.matches(":modal")), true);
  await lightbox.getByRole("button", { name: "Close image" }).click();

  await page.evaluate(() => {
    window.savedEditor = window.editor;
  });
  await page.getByRole("link", { name: "Projects", exact: true }).click();
  await page.waitForFunction(() => !!window.savedEditor && !window.editor);
  await page.locator(`a[href='/projects/${other}']`).click();
  await page.waitForFunction((id) => window.editor?.projectId === id, other);
  for (const call of [
    "getStatus",
    "getCamera",
    "resetCamera",
    "capture",
    "ready",
    "waitForFrame",
    "pick",
    "selectAt",
    "clearSelection",
    "openCommentDraft",
  ]) {
    await assert.rejects(
      page.evaluate(
        (call) => window.savedEditor[call]({ position: [0, 0, 0] }),
        call,
      ),
      /no longer active/,
    );
  }
  assert.equal(
    await page.evaluate(() => window.savedEditor === window.editor),
    false,
  );
  console.log("project switch revoked the old handle in the same document");

  await context.close();
  const unsupported = await contextFor(true);
  await unsupported.addCookies([editorCookie]);
  await unsupported.addInitScript(() => {
    Reflect.deleteProperty(Navigator.prototype, "gpu");
  });
  const unsupportedPage = await unsupported.newPage();
  await unsupportedPage.goto(route(project), { timeout: 120_000 });
  await unsupportedPage
    .getByText("WebGPU is unavailable in this browser", { exact: true })
    .waitFor();
  await assert.rejects(
    unsupportedPage.evaluate(() => window.setProjectRecordingMode(true)),
    /viewport is unavailable or still loading/,
  );
  await unsupported.close();
  const mobile = await contextFor(renderer === "webgpu", true);
  await mobile.addCookies([editorCookie]);
  const touchPage = await mobile.newPage();
  await touchPage.goto(route(project), { timeout: 120_000 });
  await touchPage.waitForFunction(() => {
    const status = window.editor?.getStatus();
    return status?.canEdit && status.state === "ready";
  });
  assert.equal(
    await touchPage.evaluate(() => matchMedia("(any-pointer: coarse)").matches),
    true,
  );
  await touchPage.evaluate(() =>
    window.editor.openCommentDraft({ position: [0, 0, 0.5] }),
  );
  const sheet = touchPage.getByRole("dialog", { name: "Scene object" });
  await sheet.getByRole("textbox", { name: "Comment text" }).waitFor();
  await sheet.getByRole("button", { name: "Close", exact: true }).click();
  await sheet.waitFor({ state: "hidden" });
  await mobile.close();
  console.log(
    "touch emulation: normal mobile draft sheet opened and closed without sending",
  );

  const guest = await contextFor(false);
  const readOnly = await guest.newPage();
  readOnly.setDefaultTimeout(90_000);
  await readOnly.goto(route(project), { timeout: 120_000 });
  await readOnly.waitForFunction(
    () => window.editor?.getStatus().state === "ready",
  );
  assert.equal(
    await readOnly.evaluate(() => window.editor.getStatus().canEdit),
    false,
  );
  await assert.rejects(
    readOnly.evaluate(() =>
      window.editor.openCommentDraft({ position: [0, 0, 0] }),
    ),
    /editor permission/i,
  );
  assert.equal(
    await readOnly.getByRole("heading", { name: "New comment" }).count(),
    0,
  );
  await readOnly.goto(`${route(project)}/agent-viewer`, { timeout: 120_000 });
  await readOnly.waitForFunction(() => !!window.scene);
  assert.equal(
    await readOnly.evaluate(() => typeof window.editor),
    "undefined",
  );
  assert.equal(
    await readOnly.evaluate(() => typeof window.scene.openCommentDraft),
    "undefined",
  );
  await guest.close();
  console.log(
    `${renderer}: editor draft, revision-checked Send, and viewer denial passed`,
  );
  if (verifyWebGpu && renderer !== "webgpu") {
    const gpuContext = await contextFor(true);
    const gpuPage = await gpuContext.newPage();
    gpuPage.on("pageerror", (error) =>
      console.error("WebGPU editor page error:", error.message),
    );
    await gpuPage.goto(route(project), { timeout: 120_000 });
    await gpuPage.waitForFunction(
      () => window.editor?.getStatus().state === "ready",
      undefined,
      { timeout: 60_000 },
    );
    const gpuFrame = await gpuPage.evaluate(() => window.editor.ready());
    assert.equal(gpuFrame.renderer, "webgpu");
    await verifyLandmark(gpuPage, pose, gpuFrame.sequence, "webgpu");
    await gpuContext.close();
  }
} finally {
  await browser.close();
}
