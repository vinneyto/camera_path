import { downloadGaussianCloud } from "@camera-path/scene-runtime/surface/adapters/3dgs-tile-webgpu/download-gaussian-cloud";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

it("reports streamed byte progress below completion until the renderer is ready", async () => {
  const progress = vi.fn();
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2]));
            controller.enqueue(new Uint8Array([3, 4]));
            controller.close();
          },
        }),
        { headers: { "Content-Length": "4" } },
      ),
  );
  const buffer = await downloadGaussianCloud(
    "/model.sog",
    new AbortController().signal,
    progress,
  );
  expect(new Uint8Array(buffer)).toEqual(new Uint8Array([1, 2, 3, 4]));
  expect(progress.mock.calls.map(([event]) => event.fraction)).toEqual([
    0, 0.45, 0.9,
  ]);
  expect(progress.mock.calls.at(-1)?.[0]).toEqual({
    fraction: 0.9,
    loadedBytes: 4,
    totalBytes: 4,
    phase: "download",
  });
});

it.each([
  new Headers(),
  new Headers({ "Content-Length": "2", "Content-Encoding": "gzip" }),
  new Headers({ "Content-Length": "2147483649" }),
  new Headers({ "Content-Length": "1e6" }),
])(
  "uses indeterminate progress if decoded size is unknown: %j",
  async (headers) => {
    const progress = vi.fn();
    vi.stubGlobal(
      "fetch",
      async () => new Response(new Uint8Array([1, 2, 3, 4]), { headers }),
    );
    await downloadGaussianCloud(
      "/model.sog",
      new AbortController().signal,
      progress,
    );
    expect(progress.mock.calls.at(-1)?.[0]).toEqual({
      fraction: null,
      loadedBytes: 4,
      totalBytes: null,
      phase: "download",
    });
  },
);

it("cancels an unfinished stream and rejects when its final scene owner releases it", async () => {
  const cancelled = vi.fn();
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(new ReadableStream({ cancel: cancelled }), {
        headers: { "Content-Length": "4" },
      }),
  );
  const controller = new AbortController();
  const result = downloadGaussianCloud("/slow.sog", controller.signal);
  const rejected = expect(result).rejects.toMatchObject({ name: "AbortError" });
  await Promise.resolve();
  controller.abort();
  await rejected;
  expect(cancelled).toHaveBeenCalledOnce();
});

it.each(["2", "6"])(
  "rejects a payload that differs from the declared byte count (%s)",
  async (declared) => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(new Uint8Array([1, 2, 3, 4]), {
          headers: { "Content-Length": declared },
        }),
    );
    await expect(
      downloadGaussianCloud("/model.sog", new AbortController().signal),
    ).rejects.toThrow("Scene file length did not match Content-Length");
  },
);

it("rejects a buffered download when cancelled before it finishes", async () => {
  const buffer = Promise.withResolvers<ArrayBuffer>();
  vi.stubGlobal("fetch", async () => ({
    ok: true,
    headers: new Headers(),
    arrayBuffer: () => buffer.promise,
  }));
  const controller = new AbortController();
  const download = downloadGaussianCloud("/model.sog", controller.signal);
  const rejected = expect(download).rejects.toMatchObject({
    name: "AbortError",
  });
  await Promise.resolve();
  controller.abort();
  buffer.resolve(new ArrayBuffer(4));
  await rejected;
});

it("reports HTTP failures instead of passing an error page to the parser", async () => {
  vi.stubGlobal(
    "fetch",
    async () => new Response("Not found", { status: 404 }),
  );
  await expect(
    downloadGaussianCloud("/missing.sog", new AbortController().signal),
  ).rejects.toThrow("Gaussian fetch failed: 404");
});
