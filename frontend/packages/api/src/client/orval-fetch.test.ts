import { afterEach, describe, expect, it, vi } from "vitest";

import {
  applyCommentProposalVersion,
  applyCommentSceneDiff,
  createAnchor,
  getCommentProposalVersion,
  getProjectCover,
  listCommentProposalVersions,
  replaceCommentSceneDiff,
  setCommentThreadWorkflow,
} from "@camera-path/api/client/generated/client";
import {
  forgetProjectRevision,
  getProjectRevision,
  orvalFetch,
  rememberProjectRevision,
} from "@camera-path/api/client/orval-fetch";

const projectId = "revision-test";
const path = `/api/v1/projects/${projectId}/anchors`;

afterEach(() => {
  forgetProjectRevision(projectId);
  vi.unstubAllGlobals();
});

it("lets the session query decide whether a 401 is still authoritative", async () => {
  const dispatchEvent = vi.fn();
  vi.stubGlobal("window", { dispatchEvent });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({}, { status: 401 })),
  );
  await expect(orvalFetch("/api/v1/auth/session", {})).rejects.toMatchObject({
    status: 401,
  });
  expect(dispatchEvent).not.toHaveBeenCalled();
  await expect(orvalFetch("/api/v1/library", {})).rejects.toMatchObject({
    status: 401,
  });
  expect(dispatchEvent).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ type: "camera-path-auth-expired" }),
  );
});

it("reports late version-read 401s locally without expiring the replacement editor", async () => {
  const dispatchEvent = vi.fn();
  vi.stubGlobal("window", { dispatchEvent });
  const held = [
    Promise.withResolvers<Response>(),
    Promise.withResolvers<Response>(),
  ];
  const expired = () =>
    Response.json({ detail: "Authentication required" }, { status: 401 });
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => expired());
  for (const { promise } of held) fetcher.mockReturnValueOnce(promise);
  fetcher.mockResolvedValueOnce(Response.json({ session_id: "replacement" }));
  vi.stubGlobal("fetch", fetcher);

  const old = Promise.allSettled([
    listCommentProposalVersions(projectId, "pin"),
    getCommentProposalVersion(projectId, "pin", "version"),
  ]);
  await expect(orvalFetch("/api/v1/auth/session", {})).resolves.toMatchObject({
    data: { session_id: "replacement" },
  });
  for (const { resolve } of held) resolve(expired());
  expect(await old).toEqual(
    [0, 1].map(() => ({
      status: "rejected",
      reason: expect.objectContaining({
        status: 401,
        message: "Authentication required",
      }),
    })),
  );
  expect(dispatchEvent).not.toHaveBeenCalled();

  // Neither an exact-version write nor a neighboring GET claims this policy.
  const versions = `/api/v1/projects/${projectId}/comment-pins/pin/thread/scene-proposals`;
  await expect(
    orvalFetch(`${versions}/version`, { method: "HEAD" }),
  ).rejects.toMatchObject({ status: 401 });
  await expect(
    orvalFetch(`${versions}/version/apply`, { method: "GET" }),
  ).rejects.toMatchObject({ status: 401 });
  await expect(
    applyCommentProposalVersion(projectId, "pin", "version", {
      review_token: "token",
    }),
  ).rejects.toMatchObject({ status: 401 });
  expect(dispatchEvent).toHaveBeenCalledTimes(3);
});

describe("resource revision transport", () => {
  it("sends If-Match on mutations and remembers the returned project ETag", async () => {
    rememberProjectRevision(projectId, 3);
    const fetcher = vi.fn().mockImplementation(
      async () =>
        new Response(JSON.stringify({ id: "a" }), {
          status: 201,
          headers: { ETag: '"4"', "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetcher);

    const result = await orvalFetch<{ data: { id: string }; status: number }>(
      path,
      {
        method: "POST",
        body: JSON.stringify({ label: "Anchor" }),
      },
    );
    expect(new Headers(fetcher.mock.calls[0][1].headers).get("If-Match")).toBe(
      '"3"',
    );
    expect(result.data.id).toBe("a");
    await orvalFetch(path, { method: "DELETE" });
    expect(new Headers(fetcher.mock.calls[1][1].headers).get("If-Match")).toBe(
      '"4"',
    );
  });

  it("refetches a resource when a parallel read returns an older revision", async () => {
    rememberProjectRevision(projectId, 5);
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response("[]", { headers: { ETag: '"4"' } }))
      .mockResolvedValueOnce(
        new Response('[{"id":"a"}]', { headers: { ETag: '"5"' } }),
      );
    vi.stubGlobal("fetch", fetcher);
    const result = await orvalFetch<{ data: Array<{ id: string }> }>(path, {
      method: "GET",
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(result.data).toEqual([{ id: "a" }]);
  });

  it("keeps workflow writes bound to the reviewed thread ETag", async () => {
    rememberProjectRevision(projectId, 5);
    const fetcher = vi.fn(async (_url: string, options: RequestInit) => {
      const revision = new Headers(options.headers).get("If-Match");
      if (revision === null) return new Response("{}", { status: 428 });
      if (revision === '"4"') return new Response("{}", { status: 409 });
      return new Response('{"status":"done"}');
    });
    vi.stubGlobal("fetch", fetcher);
    const solution = { status: "done", solution: "Actual solution" } as const;

    await expect(
      setCommentThreadWorkflow(projectId, "pin", solution, {
        headers: { "If-Match": '"4"' },
      }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      setCommentThreadWorkflow(projectId, "pin", solution),
    ).rejects.toMatchObject({ status: 428 });
    await expect(
      setCommentThreadWorkflow(projectId, "pin", solution, {
        headers: { "If-Match": '"5"' },
      }),
    ).resolves.toMatchObject({ status: 200 });
  });
});

describe("generated scene diff writes", () => {
  const diff = `/api/v1/projects/${projectId}/comment-pins/pin/thread/scene-diff`;

  it.each([undefined, 12])(
    "applies the selected immutable version using its token, not cached project revision (%s)",
    async (cachedRevision) => {
      if (cachedRevision !== undefined)
        rememberProjectRevision(projectId, cachedRevision);
      const request = { review_token: "a".repeat(64) };
      const fetcher = vi.fn(async (_url: string, _options: RequestInit) =>
        Response.json(
          { version_id: "old", applied_scene_revision: 13 },
          { headers: { ETag: '"13"' } },
        ),
      );
      vi.stubGlobal("fetch", fetcher);
      await expect(
        applyCommentProposalVersion(projectId, "pin", "old", request),
      ).resolves.toMatchObject({ status: 200, data: { version_id: "old" } });
      expect(fetcher).toHaveBeenCalledExactlyOnceWith(
        `/api/v1/projects/${projectId}/comment-pins/pin/thread/scene-proposals/old/apply`,
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify(request),
        }),
      );
      expect(
        new Headers(fetcher.mock.calls[0][1].headers).has("If-Match"),
      ).toBe(false);
      expect(getProjectRevision(projectId)).toBe(13);
    },
  );

  it("sends the exact reviewed If-Match on Apply despite a newer cached revision", async () => {
    rememberProjectRevision(projectId, 12);
    const fetcher = vi.fn(
      async (_url: string, _options: RequestInit) =>
        new Response('{"detail":"The reviewed scene changed"}', {
          status: 409,
        }),
    );
    vi.stubGlobal("fetch", fetcher);

    await expect(
      applyCommentSceneDiff(
        projectId,
        "pin",
        { revision: 3 },
        {
          headers: new Headers({ "If-Match": '"11"' }),
        },
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(`${diff}/apply`, {
      method: "POST",
      headers: expect.any(Headers),
      body: '{"revision":3}',
      cache: "no-store",
    });
    expect(
      Object.fromEntries(new Headers(fetcher.mock.calls[0][1].headers)),
    ).toEqual({
      "content-type": "application/json",
      "if-match": '"11"',
    });
    expect(getProjectRevision(projectId)).toBe(12);
  });

  it.each([undefined, 12])(
    "replaces a proposal without a project precondition or cache change (cached revision: %s)",
    async (cachedRevision) => {
      if (cachedRevision !== undefined)
        rememberProjectRevision(projectId, cachedRevision);
      const draft = {
        revision: 3,
        operations: [{ op: "delete_light" as const, object_id: "light" }],
      };
      const fetcher = vi.fn(async (_url: string, _options: RequestInit) =>
        Response.json({ ...draft, revision: 4, state: "draft", receipt: null }),
      );
      vi.stubGlobal("fetch", fetcher);

      await expect(
        replaceCommentSceneDiff(projectId, "pin", draft),
      ).resolves.toMatchObject({
        status: 200,
        data: { revision: 4 },
      });
      expect(fetcher).toHaveBeenCalledExactlyOnceWith(diff, {
        method: "PUT",
        headers: expect.any(Headers),
        body: JSON.stringify(draft),
        cache: "no-store",
      });
      expect(
        Object.fromEntries(new Headers(fetcher.mock.calls[0][1].headers)),
      ).toEqual({
        "content-type": "application/json",
      });
      expect(getProjectRevision(projectId)).toBe(cachedRevision);
    },
  );

  it("still requires and transmits the cached revision for an ordinary generated write", async () => {
    const fetcher = vi.fn(async (_url: string, _options: RequestInit) =>
      Response.json(
        { id: "anchor" },
        { status: 201, headers: { ETag: '"13"' } },
      ),
    );
    vi.stubGlobal("fetch", fetcher);
    const anchor: Parameters<typeof createAnchor>[1] = {
      label: "Anchor",
      surface_position: [0, 0, 0],
    };

    await expect(createAnchor(projectId, anchor)).rejects.toThrow(
      "Project revision is unavailable",
    );
    expect(fetcher).not.toHaveBeenCalled();
    rememberProjectRevision(projectId, 12);
    await expect(
      createAnchor(projectId, anchor, {
        headers: { "If-Match": '"11"' },
      }),
    ).resolves.toMatchObject({ status: 201 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(new Headers(fetcher.mock.calls[0][1].headers).get("If-Match")).toBe(
      '"12"',
    );
    expect(getProjectRevision(projectId)).toBe(13);
  });
});

it("returns the project cover as a JPEG blob through the generated client", async () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const fetcher = vi.fn().mockResolvedValue(
    new Response(jpeg, {
      headers: { "Content-Type": "image/jpeg" },
    }),
  );
  vi.stubGlobal("fetch", fetcher);

  const result = await getProjectCover(projectId, "cover-version");
  expect(fetcher).toHaveBeenCalledWith(
    `/api/v1/projects/${projectId}/cover/cover-version`,
    expect.objectContaining({ method: "GET" }),
  );
  expect(result.status).toBe(200);
  expect(result.data).toBeInstanceOf(Blob);
  const blob = result.data as Blob;
  expect(blob.type).toBe("image/jpeg");
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(jpeg);
});
