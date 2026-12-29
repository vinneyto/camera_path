import { GET, POST } from "@/app/api/v1/[...path]/route";
import {
  REVIEWED_COMMENT_SESSION_HEADER,
  REVIEWED_COMMENT_SESSION_UNVERIFIED,
} from "@camera-path/api/identity/reviewed-comment-session";
import { NextRequest } from "next/server";
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { SESSION_COOKIE } from "./session-cookie";

it("binds canonical native comment writes to the original wire session without binding GET recovery to it", async () => {
  const origin = "https://comments.test";
  const create = "/api/v1/projects/synthetic/comment-pins/thread";
  const key = "0a833c60-24b1-42ae-8424-c5543d42c75f";
  const receipt = `/api/v1/projects/synthetic/comment-pins/thread-receipts/${key}`;
  const payload = JSON.stringify({
    client_message_id: key,
    text: "Synthetic comment",
  });
  const sessionA = "00000000-0000-4000-8000-000000000001";
  const sessionB = "00000000-0000-4000-8000-000000000002";
  const calls: {
    path?: string;
    method?: string;
    cookieOwner?: string;
    match?: string;
    stamp?: string;
    body: string;
  }[] = [];
  let preflightUnavailable = false;
  const backend = createServer(async (req, res) => {
    const cookieOwner = req.headers.authorization?.replace(/^Bearer /, "");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({
      path: req.url,
      method: req.method,
      cookieOwner,
      match: req.headers["if-match"],
      stamp:
        req.headers[REVIEWED_COMMENT_SESSION_HEADER.toLowerCase()]?.toString(),
      body: Buffer.concat(chunks).toString(),
    });
    let status: number;
    let data: object;
    if (req.url === "/api/v1/auth/session") {
      status = preflightUnavailable
        ? 503
        : cookieOwner === "signed-out"
          ? 401
          : 200;
      data = {
        user_id: "the-same-editor",
        session_id: cookieOwner === "synthetic-a" ? sessionA : sessionB,
      };
    } else if (req.method === "POST" && req.url === create) {
      status = 201;
      data = { pin: { id: "pin-from-original-key" } };
    } else if (req.method === "GET" && req.url === receipt) {
      status = 200;
      data = { id: "pin-from-original-key" };
    } else {
      status = 404;
      data = {};
    }
    res.writeHead(status, { "Content-Type": "application/json", ETag: '"9"' });
    res.end(JSON.stringify(data));
  });
  backend.listen(0, "127.0.0.1");
  try {
    await once(backend, "listening");
    const addr = backend.address();
    if (!addr || typeof addr === "string")
      throw new Error("No loopback address");
    vi.stubEnv("CAMERA_PATH_BACKEND_URL", `http://127.0.0.1:${addr.port}`);
    function send(
      path: string,
      method: "POST" | "GET",
      actor?: string,
      stamp?: string,
    ) {
      return (method === "POST" ? POST : GET)(
        new NextRequest(origin + path, {
          method,
          headers: {
            origin,
            ...(actor && { cookie: `${SESSION_COOKIE}=${actor}` }),
            ...(stamp && { [REVIEWED_COMMENT_SESSION_HEADER]: stamp }),
            ...(method === "POST" && {
              "Content-Type": "application/json",
              "If-Match": '"8"',
            }),
          },
          ...(method === "POST" && { body: payload }),
          signal: AbortSignal.timeout(3000),
        }),
      );
    }
    for (const [actor, unavailable] of [
      ["synthetic-b", false],
      [undefined, false],
      ["signed-out", false],
      ["synthetic-a", true],
    ] as const) {
      preflightUnavailable = unavailable;
      const denied = await send(create, "POST", actor, sessionA);
      expect(denied.status).toBe(409);
      expect(await denied.json()).toMatchObject({
        code: REVIEWED_COMMENT_SESSION_UNVERIFIED,
      });
      expect(denied.headers.has("set-cookie")).toBe(false);
      expect(calls.filter(({ method }) => method === "POST")).toHaveLength(0);
    }
    preflightUnavailable = false;
    const accepted = await send(create, "POST", "synthetic-a", sessionA);
    expect(accepted.status).toBe(201);
    expect(await accepted.json()).toEqual({
      pin: { id: "pin-from-original-key" },
    });
    const checked = await send(receipt, "GET", "synthetic-b", sessionB);
    expect(checked.status).toBe(200);
    expect(checked.headers.get("cache-control")).toBe("private, no-store");
    expect(await checked.json()).toEqual({ id: "pin-from-original-key" });
    const before = calls.length;
    // Existing ordinary non-native requests still rely on normal cookie auth.
    const ordinary = await send(create, "POST", "synthetic-b");
    expect(ordinary.status).toBe(201);
    expect(await ordinary.json()).toEqual({
      pin: { id: "pin-from-original-key" },
    });
    expect(calls).toHaveLength(before + 1);
    expect(calls.filter(({ path }) => path !== "/api/v1/auth/session")).toEqual(
      [
        {
          path: create,
          method: "POST",
          cookieOwner: "synthetic-a",
          match: '"8"',
          stamp: undefined,
          body: payload,
        },
        {
          path: receipt,
          method: "GET",
          cookieOwner: "synthetic-b",
          match: undefined,
          stamp: undefined,
          body: "",
        },
        {
          path: create,
          method: "POST",
          cookieOwner: "synthetic-b",
          match: '"8"',
          stamp: undefined,
          body: payload,
        },
      ],
    );
  } finally {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => {
      backend.close(() => resolve());
      backend.closeAllConnections();
    });
  }
});
