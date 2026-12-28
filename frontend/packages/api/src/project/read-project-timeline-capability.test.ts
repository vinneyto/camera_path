import { afterEach, expect, it, vi } from "vitest";
import { readProjectTimelineCapability } from "./read-project-timeline-capability";

afterEach(() => vi.unstubAllGlobals());

it("uses a fresh same-origin capability response instead of assuming API support", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ version: 1 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ version: 2 }))
    .mockResolvedValueOnce(new Response("upstream failure", { status: 502 }))
    .mockResolvedValueOnce(new Response("not a contract"));
  vi.stubGlobal("fetch", fetch);
  const { signal } = new AbortController();
  await expect(readProjectTimelineCapability(signal)).resolves.toBe(true);
  await expect(readProjectTimelineCapability(signal)).resolves.toBe(false);
  await expect(readProjectTimelineCapability(signal)).rejects.toThrow(
    /verify seconds timeline/,
  );
  await expect(readProjectTimelineCapability(signal)).rejects.toThrow(
    /verify seconds timeline/,
  );
  await expect(readProjectTimelineCapability(signal)).rejects.toThrow(
    /verify seconds timeline/,
  );
  expect(fetch.mock.calls).toEqual(
    Array.from({ length: 5 }, () => [
      "/api/v1/capabilities/project-timeline",
      { cache: "no-store", signal },
    ]),
  );
});
