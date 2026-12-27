import { afterEach, describe, expect, it, vi } from "vitest";
import { SceneModelSourceCache } from "./scene-model-source-cache";

const f = (byte = 7) => new Response(Uint8Array.of(byte));
const consumer = () => new AbortController();
const key = '["asset","file","ply"]';

function use(cache: SceneModelSourceCache, file = key, url = "/one") {
  const lifetime = consumer();
  const acquire = cache.acquire(file, url, lifetime.signal);
  return { ...acquire, lifetime };
}

function finish(lease: ReturnType<typeof use>) {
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
    const a = use(cache);
    const progress = vi.fn();
    const b = cache.acquire(key, "/one", consumer().signal, progress);
    const c = use(cache, key, "/renewed");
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
    const next = use(cache, key, "/later");
    expect(new Uint8Array(await next.promise)[0]).toBe(7);
    finish(next);
    expect(fetch).toHaveBeenCalledTimes(1);
    cache.dispose();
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
    const old = use(cache);
    const cancelled = expect(old.promise).rejects.toMatchObject({
      name: "AbortError",
    });
    old.lifetime.abort();
    await cancelled;
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    const badTransfer = use(cache);
    await expect(badTransfer.promise).rejects.toThrow("503");
    badTransfer.lifetime.abort();
    const badDecode = use(cache);
    await badDecode.promise;
    badDecode.lifetime.abort();
    const retry = use(cache);
    await retry.promise;
    finish(retry);
    held.resolve(f(99));
    const replaced = use(cache, '["asset","new-file","ply"]');
    await replaced.promise;
    finish(replaced);
    expect(fetch).toHaveBeenCalledTimes(5);
    cache.dispose();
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
    const active = use(cache, "active");
    await active.promise;
    const first = use(cache, "first");
    await first.promise;
    finish(first);
    const second = use(cache, "second");
    await second.promise;
    finish(second);
    const alsoActive = use(cache, "active");
    await alsoActive.promise;
    expect(fetch).toHaveBeenCalledTimes(3);
    const evicted = use(cache, "first");
    await evicted.promise;
    evicted.lifetime.abort();
    await vi.advanceTimersByTimeAsync(100);
    const expired = use(cache, "second");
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
    const pending = use(previous);
    const retired = expect(pending.promise).rejects.toMatchObject({
      name: "AbortError",
    });
    previous.dispose();
    held.resolve(f());
    await retired;
    await expect(use(previous).promise).rejects.toMatchObject({
      name: "AbortError",
    });
    const current = new SceneModelSourceCache();
    const fresh = use(current);
    expect(new Uint8Array(await fresh.promise)[0]).toBe(42);
    expect(fetch).toHaveBeenCalledTimes(2);
    finish(fresh);
    current.dispose();
  });
});
