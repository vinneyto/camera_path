import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium, request } from "playwright";

const {
  origin,
  backend,
  source,
  pin,
  originalMessage,
  target,
  variant,
  output,
  database,
} = JSON.parse(process.env.CP_COMMENT_RESEND_CONFIG);
const mobile = variant.startsWith("mobile");
const newer = variant === "mobile-newer";
const fresh = variant.endsWith("-fresh");
const offline = variant.includes("-offline");
const closeQueued = variant.startsWith("desktop-offline-close");
const editQueued = variant.startsWith("mobile-offline-edit");
const cancelled = closeQueued || editQueued;
const viewport = mobile
  ? { width: 393, height: 852 }
  : { width: 1200, height: 800 };
const token = process.env.CP_COMMENT_RESEND_TOKEN;
const text = "Explicitly re-entered linked reply";
const project = `/api/v1/projects/${source}`;
const destination = `${project}/comment-pins/${pin}/thread`;
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || undefined,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
const api = await request.newContext({
  baseURL: backend,
  extraHTTPHeaders: { Authorization: `Bearer ${token}` },
});
const release = Promise.withResolvers();
const committed = Promise.withResolvers();
try {
  const context = await browser.newContext({
    viewport,
    hasTouch: mobile,
    isMobile: mobile,
  });
  await context.addCookies([
    { name: "camera-path-session", value: token, url: origin, httpOnly: true },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const named = (role, name) => page.getByRole(role, { name, exact: true });
  const open = named("button", "Open comment: Original pin");
  const close = named("button", mobile ? "Close" : "Close comment");
  const input = named("textbox", mobile ? "Comment text" : "Comment message");
  const send = named("button", "Send comment");
  const attach = named("button", "Add attachment");
  const pendingLink = named("group", "Pending project link");
  const picker = named("dialog", "Link another project");
  const press = (control) => (mobile ? control.tap() : control.click());
  const posts = [];
  async function enterReply() {
    await input.fill(text);
    await press(attach);
    await press(named("menuitem", "Link another project"));
    await press(picker.getByRole("button", { name: target.name, exact: true }));
    await pendingLink.waitFor();
  }
  await page.route(
    /\/comment-pins\/.*thread(?:\/reviewed-send)?$/,
    async (route) => {
      const req = route.request();
      if (req.method() !== "POST") return route.continue();
      const path = new URL(req.url()).pathname;
      const revision = req.headers()["if-match"];
      posts.push({ path, revision, body: req.postData() });
      if (!fresh && posts.length === 1) {
        const patch = await api.patch(project, {
          headers: { "If-Match": revision },
          data: { name: "Concurrent source edit" },
        });
        assert.equal(patch.status(), 200);
        posts[0].concurrentRevision = patch.headers().etag;
      }
      if (newer && posts.length === 2) {
        const response = await route.fetch();
        committed.resolve(response.status());
        await release.promise;
        return route.fulfill({ response });
      }
      await route.continue();
    },
  );

  const receive = (status) =>
    page.waitForResponse(
      (r) =>
        r.request().method() === "POST" &&
        new URL(r.url()).pathname === destination &&
        r.status() === status,
    );
  const readThread = async () => {
    const response = await api.get(destination);
    assert.equal(response.status(), 200);
    return { data: await response.json(), etag: response.headers().etag };
  };
  await page.goto(`${origin}/projects/${source}`);
  await page.waitForFunction(
    () =>
      window.editor?.getStatus().state === "ready" &&
      window.editor.getStatus().canEdit,
    null,
    { timeout: 45000 },
  );
  await press(open);
  await enterReply();
  const priorPosts = Number(!fresh);
  if (!fresh) {
    const before = await readThread();
    const rejected = receive(409);
    await press(send);
    assert.equal((await (await rejected).json()).code, "revision_conflict");
    await page
      .getByText(
        "The project changed. Review the latest data, then send again.",
        { exact: true },
      )
      .waitFor();
    assert.deepEqual((await readThread()).data, before.data);
    const oldInput = await input.elementHandle();
    await press(close);
    await input.waitFor({ state: "hidden" });
    assert.equal(
      await oldInput.evaluate((element) => element.isConnected),
      false,
    );
    await press(open);
    assert.equal(await input.inputValue(), "");
    await enterReply();
  }
  const before = await readThread();
  assert.equal(posts.length, priorPosts);
  const evidence = process.env.CP_COMMENT_RESEND_EVIDENCE;
  if (evidence)
    await page.screenshot({ path: join(evidence, `${variant}-draft.png`) });

  let finalText = text;
  let cancellation;
  if (offline) {
    await context.setOffline(true);
    await page.waitForFunction(() => !navigator.onLine);
    await press(send);
    await page.waitForFunction(
      (button) => button.disabled,
      await send.elementHandle(),
    );
    assert.equal(posts.length, priorPosts);
    assert.deepEqual(await readThread(), before);
    if (closeQueued) {
      await press(close);
      await input.waitFor({ state: "hidden" });
    }
    if (editQueued) {
      finalText = "Changed while the send was offline";
      await input.fill(finalText);
    }
  }
  let accepted;
  if (cancelled) {
    await context.setOffline(false);
    await page.waitForFunction(() => navigator.onLine);
    if (closeQueued) await press(open);
    // The attachment action stays locked until TanStack settles on reconnect.
    // After that point neither a queued POST nor a write receipt may exist.
    await pressable(attach);
    const afterCancel = await readThread();
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      cancellation = {
        posts: posts.length - priorPosts,
        receipts: db
          .prepare(
            "SELECT COUNT(*) AS count FROM comment_submissions WHERE project_id=? AND message_id<>?",
          )
          .get(source, originalMessage).count,
        beforeRevision: before.etag,
        afterRevision: afterCancel.etag,
      };
    } finally {
      db.close();
    }
    console.log(JSON.stringify({ variant, cancellation }));
    assert.equal(
      posts.length,
      priorPosts,
      "Retired ordinary Send reached transport",
    );
    assert.deepEqual(
      afterCancel,
      before,
      "Retired ordinary Send changed the saved thread or revision",
    );
    assert.equal(
      cancellation.receipts,
      0,
      "Retired ordinary Send left a SQLite receipt",
    );
    if (closeQueued) {
      assert.equal(await input.inputValue(), "");
      await enterReply();
    } else {
      assert.equal(await input.inputValue(), finalText);
      await pendingLink.waitFor();
    }
    assert.equal(posts.length, priorPosts);
    accepted = receive(201);
    await press(send);
  } else {
    accepted = receive(201);
    if (offline) await context.setOffline(false);
    else await press(send);
  }
  const remaining = newer ? ` ${text} ` : "";
  if (newer) {
    assert.equal(await committed.promise, 201);
    // Change the ordinary draft while the already committed receipt is held.
    // Its trimmed payload still matches, but its edit identity does not.
    assert.equal(await send.isDisabled(), true);
    await input.fill(remaining);
    release.resolve();
  }
  const { message } = await (await accepted).json();
  await page
    .getByLabel("Comment history")
    .getByText(finalText, { exact: true })
    .waitFor();
  await pressable(attach);
  const after = await readThread();
  assert.deepEqual(after.data.messages, [...before.data.messages, message]);
  assert.deepEqual(message.linked_project, {
    project_id: target.id,
    name: target.name,
  });
  assert.equal(posts.length, priorPosts + 1);
  const last = posts.at(-1);
  assert.equal(last.path, destination);
  assert.equal(last.revision, before.etag);
  if (!fresh) {
    assert.equal(last.revision, posts[0].concurrentRevision);
    if (!editQueued) assert.equal(last.body, posts[0].body);
    else
      assert.notEqual(
        JSON.parse(last.body).client_message_id,
        JSON.parse(posts[0].body).client_message_id,
      );
  }
  assert.equal(message.text, finalText);
  const statuses = fresh ? [201] : [409, 201];
  const form = {
    value: await input.inputValue(),
    pendingLink: await pendingLink.count(),
    sendEnabled: await send.isEnabled(),
  };
  console.log(
    JSON.stringify({
      variant,
      statuses,
      form,
      message: message.id,
    }),
  );
  if (evidence)
    await page.screenshot({ path: join(evidence, `${variant}-receipt.png`) });
  assert.deepEqual(form, {
    value: remaining,
    pendingLink: Number(newer),
    sendEnabled: newer,
  });
  if (!newer) {
    await send.evaluate((button) => button.click());
    assert.deepEqual(await readThread(), after);
    assert.equal(posts.length, priorPosts + 1);
  }
  await writeFile(
    output,
    JSON.stringify({
      variant,
      viewport,
      chromium: browser.version(),
      statuses,
      form,
      cancellation,
      revision: after.etag,
      pin,
      source,
      target: target.id,
      message,
      postRevision: last.revision,
      clientMessageId: JSON.parse(last.body).client_message_id,
    }),
  );

  function pressable(locator) {
    // Wait until the async submission has settled, not just for history to render.
    return mobile
      ? locator.tap({ trial: true })
      : locator.click({ trial: true });
  }
} finally {
  release.resolve();
  await api.dispose();
  await browser.close();
}
