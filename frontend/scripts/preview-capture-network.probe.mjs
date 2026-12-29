import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { chromium } from "playwright";
import {
  finishDiscoveryRoute,
  withResponseWaits,
} from "./preview-capture-network.mjs";

async function loopback(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const browser = await chromium.launch({
    executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const origin = `http://127.0.0.1:${server.address().port}`;
  await page.goto(origin);
  return { page, origin };
}

test(
  "canceled fetch and held discovery complete their own routes",
  { timeout: 10000 },
  async (t) => {
    const fetching = Promise.withResolvers();
    const releaseFetch = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const { page, origin } = await loopback(t, async (req, res) => {
      if (req.url === "/discovery/fetch") {
        res.writeHead(200, { "content-type": "application/json" });
        res.flushHeaders();
        fetching.resolve();
        await releaseFetch.promise;
      }
      res.end(req.url === "/" ? "<html></html>" : '{"scene_revision":4}');
    });
    const keys = ["fetch", "held", "sibling"];
    const observed = new Map(
      keys.map((key) => [
        key,
        {
          ready: Promise.withResolvers(),
          done: Promise.withResolvers(),
          operations: [],
        },
      ]),
    );
    const active = new Map();
    page.on("requestfailed", (request) => active.get(request)?.abort());
    await page.route(`${origin}/discovery/*`, async (route) => {
      const request = route.request();
      const item = observed.get(request.url().split("/").at(-1));
      const controller = new AbortController();
      active.set(request, controller);
      try {
        await finishDiscoveryRoute(
          {
            fetch: (options) => route.fetch(options),
            abort: (code) => {
              item.operations.push(code);
              return route.abort(code);
            },
            fulfill: (options) => {
              item.operations.push("fulfill");
              return route.fulfill(options);
            },
          },
          controller.signal,
          async (response, canceled) => {
            assert.deepEqual(await response.json(), { scene_revision: 4 });
            item.ready.resolve();
            await Promise.race([gate.promise, canceled]);
          },
        );
        item.done.resolve();
      } catch (error) {
        // The test observes this independently of the browser fetch's result.
        item.done.resolve(error);
      } finally {
        active.delete(request);
      }
    });
    await page.evaluate((keys) => {
      window.fixtureRequests = Object.fromEntries(
        keys.map((key) => {
          const controller = new AbortController();
          const result = fetch(`/discovery/${key}`, {
            signal: controller.signal,
          }).then(
            (response) => response.text(),
            (error) => error.name,
          );
          return [key, { controller, result }];
        }),
      );
    }, keys);
    try {
      const [fetch, held, sibling] = keys.map((key) => observed.get(key));
      await Promise.all([
        fetching.promise,
        held.ready.promise,
        sibling.ready.promise,
      ]);
      await page.evaluate(() => {
        window.fixtureRequests.fetch.controller.abort();
        window.fixtureRequests.held.controller.abort();
      });
      assert.deepEqual(
        await Promise.all([fetch.done.promise, held.done.promise]),
        [undefined, undefined],
      );
      assert.deepEqual(fetch.operations, ["aborted"]);
      assert.deepEqual(held.operations, ["aborted"]);
      assert.deepEqual(sibling.operations, []);
      assert.equal(active.size, 1);
      releaseFetch.resolve();
      gate.resolve();
      assert.equal(await sibling.done.promise, undefined);
      assert.deepEqual(sibling.operations, ["fulfill"]);
      assert.deepEqual(
        await page.evaluate(() =>
          Promise.all(
            Object.values(window.fixtureRequests).map(({ result }) => result),
          ),
        ),
        ["AbortError", "AbortError", '{"scene_revision":4}'],
      );
      await page.unrouteAll({ behavior: "wait" });
      assert.equal(active.size, 0);
    } finally {
      releaseFetch.resolve();
      gate.resolve();
    }
  },
);

test("cancel during body parsing aborts once and observes a late rejection", async () => {
  const controller = new AbortController();
  const parse = Promise.withResolvers();
  const parsing = Promise.withResolvers();
  const operations = [];
  const route = finishDiscoveryRoute(
    {
      fetch: async () => ({
        ok: () => true,
        json: () => {
          parsing.resolve();
          return parse.promise;
        },
      }),
      abort: async (code) => operations.push(code),
      fulfill: async () => operations.push("fulfill"),
    },
    controller.signal,
    (response) => response.json(),
  );
  await parsing.promise;
  controller.abort();
  await route;
  parse.reject(new Error("body already canceled"));
  await new Promise(setImmediate);
  assert.deepEqual(operations, ["aborted"]);
});

test("terminal route errors surface without a second terminal action", async () => {
  const controller = new AbortController();
  const terminalError = new Error("interception abort failed");
  const operations = [];
  controller.abort();
  await assert.rejects(
    finishDiscoveryRoute(
      {
        abort: async (code) => {
          operations.push(code);
          throw terminalError;
        },
        fulfill: async () => operations.push("fulfill"),
      },
      controller.signal,
      () => {},
    ),
    (error) => error === terminalError,
  );
  assert.deepEqual(operations, ["aborted"]);
});

test("an abort during terminal fulfillment does not retry or hide the failure", async () => {
  const controller = new AbortController();
  const terminalError = new Error("interception fulfill failed");
  const operations = [];
  await assert.rejects(
    finishDiscoveryRoute(
      {
        fetch: async () => ({ ok: () => true }),
        abort: async (code) => operations.push(code),
        fulfill: async () => {
          operations.push("fulfill");
          controller.abort();
          throw terminalError;
        },
      },
      controller.signal,
      () => {},
    ),
    (error) => error === terminalError,
  );
  assert.deepEqual(operations, ["fulfill"]);
});

test(
  "both response waits are observed and abandoned while a real PATCH stalls",
  { timeout: 10000 },
  async (t) => {
    const pending = Promise.withResolvers();
    const release = Promise.withResolvers();
    const { page, origin } = await loopback(t, async (req, res) => {
      if (req.method === "PATCH") {
        pending.resolve();
        await release.promise;
      }
      res.end();
    });
    t.after(() => release.resolve());
    const listeners = (event) => page.listenerCount(event);
    const before = [listeners("response"), listeners("close")];
    let finished = false;
    let operation;
    const waiting = withResponseWaits(
      page,
      [
        ["the newer scene", () => false],
        ["the newer metadata", () => false],
      ],
      (signal) => {
        operation = (async () => {
          await page
            .context()
            .request.patch(`${origin}/advance`, { maxRetries: 0 });
          finished = true;
          signal.throwIfAborted();
        })();
        return operation;
      },
      { timeout: 350 },
    );
    const rejected = assert.rejects(
      waiting,
      /Timed out waiting for the newer scene/,
    );
    await pending.promise;
    try {
      await rejected;
      assert.equal(finished, false);
      assert.deepEqual([listeners("response"), listeners("close")], before);
    } finally {
      release.resolve();
    }
    await assert.rejects(operation, { name: "AbortError" });
  },
);

test("an earlier action failure is not replaced by either response wait", async () => {
  const page = new EventEmitter();
  const cause = new Error("PATCH rejected before either read");
  await assert.rejects(
    withResponseWaits(
      page,
      [
        ["scene", () => false],
        ["metadata", () => false],
      ],
      async () => {
        throw cause;
      },
    ),
    (error) => error === cause,
  );
  assert.equal(page.listenerCount("response"), 0);
  assert.equal(page.listenerCount("close"), 0);
});
