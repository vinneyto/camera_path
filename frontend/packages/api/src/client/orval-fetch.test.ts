import { afterEach, describe, expect, it, vi } from "vitest";

import {
  applyCommentSceneDiff,
  createAnchor,
  createCommentSceneProposal,
  duplicateProject,
  getProjectCover,
  getProject,
  groupSceneObjects,
  listSceneObjects,
  patchProjectTimeline,
  replaceCommentSceneDiff,
  setCommentThreadWorkflow,
  ungroupSceneObjects,
} from "@camera-path/api/client/generated/client";
import {
  forgetProjectRevision,
  getProjectRevision,
  orvalFetch,
  rememberProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { projectApi } from "@camera-path/api/project";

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

it("keeps a bound duplicate denial local to the initiating request", async () => {
  const dispatchEvent = vi.fn();
  vi.stubGlobal("window", { dispatchEvent });
  vi.stubGlobal("fetch", async () => Response.json({}, { status: 401 }));
  const body = { request_id: "stable-attempt" };
  await expect(
    duplicateProject(projectId, body, {
      headers: { "X-Camera-Path-Duplicate-Session": "initiating-session" },
    }),
  ).rejects.toMatchObject({ status: 401 });
  expect(dispatchEvent).not.toHaveBeenCalled();
  await expect(duplicateProject(projectId, body)).rejects.toMatchObject({
    status: 401,
  });
  expect(dispatchEvent).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ type: "camera-path-auth-expired" }),
  );
});

describe("resource revision transport", () => {
  it("replays a duplicate with the original If-Match without publishing an unaccepted revision", async () => {
    const copyId = "duplicate-result";
    const attempt = {
      projectId,
      revision: 7,
      requestId: "stable-attempt",
      sessionId: "initiating-session",
    };
    const endpoint = `/api/v1/projects/${projectId}/duplicate`;
    const requests: {
      body: unknown;
      etag: string | null;
      session: string | null;
    }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        assertRequest(url, init);
        requests.push({
          body: JSON.parse(String(init.body)),
          etag: new Headers(init.headers).get("If-Match"),
          session: new Headers(init.headers).get(
            "X-Camera-Path-Duplicate-Session",
          ),
        });
        return Response.json(
          { id: copyId, revision: 8 },
          { status: 201, headers: { ETag: '"8"' } },
        );
      }),
    );
    function assertRequest(url: string, init: RequestInit) {
      expect(url).toContain(endpoint);
      expect(init.method).toBe("POST");
    }
    try {
      await expect(projectApi.duplicate(attempt)).resolves.toMatchObject({
        id: copyId,
      });
      expect(getProjectRevision(projectId)).toBeUndefined();
      expect(getProjectRevision(copyId)).toBeUndefined();
      rememberProjectRevision(projectId, 20);
      await projectApi.duplicate(attempt);
      const request = {
        body: { request_id: "stable-attempt" },
        etag: '"7"',
        session: "initiating-session",
      };
      expect(requests).toEqual([request, request]);
      expect(getProjectRevision(projectId)).toBe(20);
      expect(getProjectRevision(copyId)).toBeUndefined();
    } finally {
      forgetProjectRevision(copyId);
    }
  });

  it("keeps the edited timeline's ETag even with newer cached project metadata", async () => {
    const matches: (string | null)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const match = new Headers(init.headers).get("If-Match");
        matches.push(match);
        return matches.length === 1 && match === '"7"'
          ? Response.json({}, { headers: { ETag: '"8"' } })
          : Response.json({}, { status: 409 });
      }),
    );
    const patch = { duration_seconds: 12 };
    await patchProjectTimeline(projectId, patch, {
      headers: { "If-Match": '"7"' },
    });
    expect(getProjectRevision(projectId)).toBe(8);
    rememberProjectRevision(projectId, 20);
    await expect(
      patchProjectTimeline(projectId, patch, {
        headers: { "If-Match": '"7"' },
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(matches).toEqual(['"7"', '"7"']);
    expect(getProjectRevision(projectId)).toBe(20);
  });

  it.each(["group", "ungroup"] as const)(
    "binds generated %s to the scene list, not the newer project GET",
    async (operation) => {
      const base = `/api/v1/projects/${projectId}`;
      const list = `${base}/scene-objects`;
      const group = { id: "parent", group: true, parent_id: null };
      const child = { id: "unseen", parent_id: group.id };
      let revision = 7;
      let rows: { id: string; group: boolean; parent_id: string | null }[] = [
        group,
        { id: "root", group: false, parent_id: null },
      ];
      const writes: (string | null)[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init: RequestInit) => {
          const etag = `"${revision}"`;
          const headers = { ETag: etag };
          if (url.endsWith(list)) return Response.json(rows, { headers });
          if (url.endsWith(base))
            return Response.json({ id: projectId }, { headers });
          expect(init.method).toBe("POST");
          const match = new Headers(init.headers).get("If-Match");
          writes.push(match);
          if (match === null) return Response.json({}, { status: 428 });
          if (match !== etag) return Response.json({}, { status: 409 });
          revision++;
          const receipt = { ETag: `"${revision}"` };
          if (operation === "ungroup") {
            expect(url.endsWith(`${list}/parent/ungroup`)).toBe(true);
            rows = rows
              .filter((row) => row.id !== group.id)
              .map((row) => ({
                ...row,
                parent_id: null,
              }));
            return new Response(null, { status: 204, headers: receipt });
          }
          expect(url.endsWith(`${list}/group`)).toBe(true);
          expect(JSON.parse(String(init.body))).toEqual({
            object_ids: ["parent", "root"],
          });
          const created = { id: "new", group: true, parent_id: null };
          rows = [
            ...rows.map((row) =>
              row.parent_id ? row : { ...row, parent_id: created.id },
            ),
            created,
          ];
          return Response.json(created, { status: 201, headers: receipt });
        }),
      );
      const rendered = await listSceneObjects(projectId);
      const change = (etag?: string) => {
        const options = etag ? { headers: { "If-Match": etag } } : undefined;
        return operation === "group"
          ? groupSceneObjects(
              projectId,
              { object_ids: ["parent", "root"] },
              options,
            )
          : ungroupSceneObjects(projectId, "parent", options);
      };
      expect(rendered.headers.get("ETag")).toBe('"7"');
      rows = [...rows, { ...child, group: false }];
      revision = 8;
      const before = structuredClone(rows);
      await getProject(projectId);
      expect(getProjectRevision(projectId)).toBe(8);
      await expect(change(rendered.headers.get("ETag")!)).rejects.toMatchObject(
        { status: 409 },
      );
      expect(writes).toEqual(['"7"']);
      const fresh = await listSceneObjects(projectId);
      expect(fresh.data).toEqual(before);
      expect(fresh.headers.get("ETag")).toBe('"8"');
      await expect(change()).rejects.toMatchObject({ status: 428 });
      await expect(change(fresh.headers.get("ETag")!)).resolves.toMatchObject({
        status: operation === "group" ? 201 : 204,
      });
      expect(writes).toEqual(['"7"', null, '"8"']);
      const after = await listSceneObjects(projectId);
      if (after.status !== 200) throw new Error("Scene readback failed");
      expect(after.headers.get("ETag")).toBe('"9"');
      expect(after.data.find(({ id }) => id === child.id)?.parent_id).toBe(
        operation === "group" ? group.id : null,
      );
    },
  );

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
        "peer-b",
        { proposal_id: "shared-proposal", revision: 3 },
        {
          headers: new Headers({ "If-Match": '"11"' }),
        },
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      diff.replace("comment-pins/pin/", "comment-pins/peer-b/") + "/apply",
      {
        method: "POST",
        headers: expect.any(Headers),
        body: '{"proposal_id":"shared-proposal","revision":3}',
        cache: "no-store",
      },
    );
    expect(
      Object.fromEntries(new Headers(fetcher.mock.calls[0][1].headers)),
    ).toEqual({
      "content-type": "application/json",
      "if-match": '"11"',
    });
    expect(getProjectRevision(projectId)).toBe(12);
  });

  it.each([undefined, 12])(
    "authors a shared proposal without touching canonical revision %s",
    async (cachedRevision) => {
      if (cachedRevision !== undefined)
        rememberProjectRevision(projectId, cachedRevision);
      const body = {
        pin_ids: ["peer-a", "peer-b"],
        operations: [{ op: "delete_light" as const, object_id: "light" }],
      };
      // Even an unexpected upstream ETag must not become canonical authority.
      const fetcher = vi.fn(async (_url: string, _options: RequestInit) =>
        Response.json(
          { proposal_id: "shared-proposal" },
          {
            status: 201,
            headers: { ETag: '"99"' },
          },
        ),
      );
      vi.stubGlobal("fetch", fetcher);
      await expect(
        createCommentSceneProposal(projectId, body),
      ).resolves.toMatchObject({ status: 201 });
      expect(fetcher).toHaveBeenCalledExactlyOnceWith(
        `/api/v1/projects/${projectId}/comment-scene-diffs`,
        {
          method: "POST",
          headers: expect.any(Headers),
          body: JSON.stringify(body),
          cache: "no-store",
        },
      );
      expect(
        Object.fromEntries(new Headers(fetcher.mock.calls[0][1].headers)),
      ).toEqual({ "content-type": "application/json" });
      expect(getProjectRevision(projectId)).toBe(cachedRevision);
    },
  );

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
