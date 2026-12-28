import { afterEach, describe, expect, it, vi } from "vitest";
import { SceneModelSourceCache } from "./scene-model-source-cache";

const f = (byte = 7) => new Response(Uint8Array.of(byte));
const consumer = () => new AbortController();
const key = '["asset","file","ply"]';

function acquireFile(cache: SceneModelSourceCache, file = key, url = "/one") {
  const lifetime = consumer();
  const acquire = cache.acquire(file, url, lifetime.signal);
  return { ...acquire, lifetime };
}

function finish(lease: ReturnType<typeof acquireFile>) {
  lease.ready();
  lease.lifetime.abort();
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("SceneModelSourceCache", () => {
  it("shares the transfer, isolates cancellation and buffers, and ignores renewed URLs", async () => {
    const response = Promise.withResolvers<Response>();
    const fetch = vi.fn(() => response.promise);
    vi.stubGlobal("fetch", fetch);
    const cache = new SceneModelSourceCache();
    const a = acquireFile(cache);
    const progress = vi.fn();
    const b = cache.acquire(key, "/one", consumer().signal, progress);
    const c = acquireFile(cache, key, "/renewed");
    const cancelled = expect(a.promise).rejects.toMatchObject({
      name: "AbortError",
    });
    a.lifetime.abort();
    response.resolve(f());
    await cancelled;
    const [left, right] = await Promise.all([b.promise, c.promise]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(progress).toHaveBeenLastCalledWith(
      expect.objectContaining({ loadedBytes: 1 }),
    );
    new Uint8Array(left)[0] = 99;
    expect(new Uint8Array(right)[0]).toBe(7);
    finish(c);
    const next = acquireFile(cache, key, "/later");
    expect(new Uint8Array(await next.promise)[0]).toBe(7);
    finish(next);
    expect(fetch).toHaveBeenCalledTimes(1);
    cache.dispose();
  });

  it("retries the failed transport once using a live joiner's different lease", async () => {
    const expired = Promise.withResolvers<Response>();
    const renewed = Promise.withResolvers<Response>();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(expired.promise)
      .mockReturnValueOnce(renewed.promise);
    vi.stubGlobal("fetch", fetch);
    const cache = new SceneModelSourceCache();
    try {
      const a = acquireFile(cache, key, "/lease-a");
      const b = acquireFile(cache, key, "/lease-b");
      const anotherB = acquireFile(cache, key, "/lease-b");
      const bytes = Promise.all([a.promise, b.promise, anotherB.promise]);
      void bytes.catch(() => {});
      expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/lease-a"]);
      expired.resolve(new Response(null, { status: 403 }));
      renewed.resolve(f(42));
      const buffers = await bytes;
      expect(new Set(buffers).size).toBe(3);
      expect(buffers.map((buffer) => new Uint8Array(buffer)[0])).toEqual([
        42, 42, 42,
      ]);
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        "/lease-a",
        "/lease-b",
      ]);
    } finally {
      cache.dispose();
    }
  });

  it("aborts a last pending transfer, retries after transport or decode failure, and fetches new versions", async () => {
    const held = Promise.withResolvers<Response>();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(held.promise)
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockImplementation(async () => f());
    vi.stubGlobal("fetch", fetch);
    const cache = new SceneModelSourceCache();
    const old = acquireFile(cache);
    const cancelled = expect(old.promise).rejects.toMatchObject({
      name: "AbortError",
    });
    old.lifetime.abort();
    await cancelled;
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    const badTransfer = acquireFile(cache);
    await expect(badTransfer.promise).rejects.toThrow("503");
    badTransfer.lifetime.abort();
    const badDecode = acquireFile(cache);
    await badDecode.promise;
    badDecode.lifetime.abort();
    const retry = acquireFile(cache);
    await retry.promise;
    finish(retry);
    held.resolve(f(99));
    const replaced = acquireFile(cache, '["asset","new-file","ply"]');
    await replaced.promise;
    finish(replaced);
    expect(fetch).toHaveBeenCalledTimes(5);
    cache.dispose();
  });

  it("uses a placement's current URL but does not follow another renewal after the retry", async () => {
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    vi.stubGlobal("fetch", fetch);
    const cache = new SceneModelSourceCache();
    try {
      let url = "/a";
      const a = cache.acquire(
        key,
        url,
        consumer().signal,
        undefined,
        () => url,
      );
      const failure = expect(a.promise).rejects.toThrow("403");
      url = "/b";
      first.resolve(new Response(null, { status: 403 }));
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      url = "/c";
      const c = acquireFile(cache, key, url);
      const joinedFailure = expect(c.promise).rejects.toThrow("403");
      second.resolve(new Response(null, { status: 403 }));
      await Promise.all([failure, joinedFailure]);
      expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/a", "/b"]);
    } finally {
      cache.dispose();
    }
  });

  it("does not retry the same URL or a departed joiner's URL, but allows a fresh acquisition", async () => {
    const held = Promise.withResolvers<Response>();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(held.promise)
      .mockImplementation(async () => f());
    vi.stubGlobal("fetch", fetch);
    const cache = new SceneModelSourceCache();
    try {
      const a = acquireFile(cache, key, "/a");
      const same = acquireFile(cache, key, "/a");
      const released = acquireFile(cache, key, "/b");
      const cancelled = expect(released.promise).rejects.toMatchObject({
        name: "AbortError",
      });
      released.lifetime.abort();
      await cancelled;
      const errors = [a, same].map(({ promise }) =>
        expect(promise).rejects.toThrow("503"),
      );
      held.resolve(new Response(null, { status: 503 }));
      await Promise.all(errors);
      expect(fetch).toHaveBeenCalledOnce();
      const explicitRetry = acquireFile(cache, key, "/a");
      expect(new Uint8Array(await explicitRetry.promise)[0]).toBe(7);
      expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/a", "/a"]);
    } finally {
      cache.dispose();
    }
  });

  it("bounds idle entries by bytes and TTL without dropping active acquisitions", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async () => f());
    vi.stubGlobal("fetch", fetch);
    const cache = new SceneModelSourceCache({
      maxIdleBytes: 1,
      maxIdleEntries: 2,
      idleMs: 100,
    });
    const active = acquireFile(cache, "active");
    await active.promise;
    const first = acquireFile(cache, "first");
    await first.promise;
    finish(first);
    const second = acquireFile(cache, "second");
    await second.promise;
    finish(second);
    const alsoActive = acquireFile(cache, "active");
    await alsoActive.promise;
    expect(fetch).toHaveBeenCalledTimes(3);
    const evicted = acquireFile(cache, "first");
    await evicted.promise;
    evicted.lifetime.abort();
    await vi.advanceTimersByTimeAsync(100);
    const expired = acquireFile(cache, "second");
    await expired.promise;
    expired.lifetime.abort();
    expect(fetch).toHaveBeenCalledTimes(5);
    finish(alsoActive);
    finish(active);
    cache.dispose();
  });

  it("retires an entire scope synchronously, including a transfer ignoring abort", async () => {
    const held = Promise.withResolvers<Response>();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(held.promise)
      .mockImplementation(async () => f(42));
    vi.stubGlobal("fetch", fetch);
    const previous = new SceneModelSourceCache();
    const pending = acquireFile(previous);
    const retired = expect(pending.promise).rejects.toMatchObject({
      name: "AbortError",
    });
    previous.dispose();
    held.resolve(f());
    await retired;
    await expect(acquireFile(previous).promise).rejects.toMatchObject({
      name: "AbortError",
    });
    const current = new SceneModelSourceCache();
    const fresh = acquireFile(current);
    expect(new Uint8Array(await fresh.promise)[0]).toBe(42);
    expect(fetch).toHaveBeenCalledTimes(2);
    finish(fresh);
    current.dispose();
  });
});
