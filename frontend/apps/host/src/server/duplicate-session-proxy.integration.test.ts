import { GET } from "@/app/api/v1/[...path]/route";
import { getEditorSession } from "@camera-path/api/client/generated/client";
import { orvalFetch } from "@camera-path/api/client/orval-fetch";
import { projectApi } from "@camera-path/api/project";
import { NextRequest } from "next/server";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { expect, it, vi } from "vitest";
import { SESSION_COOKIE } from "./session-cookie";

const sessionA = "00000000-0000-4000-8000-000000000001";
const sessionB = "00000000-0000-4000-8000-000000000002";
const sessionHeader = "X-Camera-Path-Duplicate-Session";
const path = "/api/v1/projects/synthetic-source/duplicate";
const attempt = {
  projectId: "synthetic-source",
  requestId: "00000000-0000-4000-8000-000000000003",
  revision: 7,
  sessionId: sessionA,
};

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No loopback address");
  return `http://127.0.0.1:${address.port}`;
}

function close(server: Server) {
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

it("binds a duplicate POST to the exact cookie session without expiring its replacement", async () => {
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const upstreamPosts: object[] = [];
  let login = "a";
  let revoked = false;
  let sessionMode: "current" | "unavailable" | "malformed" = "current";
  const backend = createServer(async (req, res) => {
    const token = req.headers.authorization;
    function send(status: number, body: object) {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    }
    if (req.url === "/api/v1/auth/login") {
      send(200, { access_token: login, expires_in: 60 });
    } else if (req.url === "/api/v1/auth/session") {
      if (sessionMode === "unavailable") send(503, { detail: "unavailable" });
      else if (sessionMode === "malformed") send(200, { session_id: null });
      else if ((token === "Bearer a" && !revoked) || token === "Bearer b")
        send(200, {
          username: "same-editor",
          user_id: "same-editor",
          session_id: token === "Bearer a" ? sessionA : sessionB,
        });
      else send(401, { detail: "No session" });
    } else if (req.url === path && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      upstreamPosts.push({
        token,
        match: req.headers["if-match"],
        internalHeader: req.headers[sessionHeader.toLowerCase()],
        body: JSON.parse(Buffer.concat(chunks).toString()),
      });
      if (token === "Bearer a") {
        arrived.resolve();
        await release.promise;
        send(401, { detail: "Revoked after preflight" });
      } else {
        send(409, { code: "revision_conflict", detail: "Source changed" });
      }
    } else if (req.url === "/api/v1/auth/logout") {
      send(200, { signed_out: true });
    } else {
      send(401, { detail: "Ordinary auth denial" });
    }
  });

  // Host the real Next app route over HTTP on a second disposable listener;
  // the adapter only converts Node streams/headers to the Next route API.
  const proxy = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const response = await GET(
        new NextRequest(`http://${req.headers.host}${req.url}`, {
          method: req.method,
          headers: req.headers as Record<string, string>,
          ...(chunks.length && { body: Buffer.concat(chunks).toString() }),
        }),
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      res.destroy(error instanceof Error ? error : undefined);
    }
  });

  const realFetch = globalThis.fetch;
  const window = new EventTarget();
  const expired = vi.fn();
  window.addEventListener("camera-path-auth-expired", expired);
  let cookie: string | undefined;
  let lateSetCookie: string | null | undefined;
  try {
    vi.stubEnv("CAMERA_PATH_BACKEND_URL", await listen(backend));
    const origin = await listen(proxy);
    vi.stubGlobal("window", window);
    // Resolve the generated client's same-origin URLs and apply the actual
    // session Set-Cookie (including expiry); absolute upstream fetch is real.
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      if (typeof input !== "string" || !input.startsWith("/"))
        return realFetch(input, init);
      const headers = new Headers(init?.headers);
      headers.set("Origin", origin);
      if (cookie) headers.set("Cookie", cookie);
      const response = await realFetch(origin + input, {
        ...init,
        headers,
        signal: AbortSignal.timeout(3000),
      });
      const setCookie = response.headers.get("set-cookie");
      if (input === path && headers.get("cookie") === `${SESSION_COOKIE}=a`)
        lateSetCookie = setCookie;
      if (setCookie?.startsWith(`${SESSION_COOKIE}=`))
        cookie = setCookie.includes("Max-Age=0")
          ? undefined
          : setCookie.split(";", 1)[0];
      return response;
    });
    async function signIn() {
      await orvalFetch("/api/v1/auth/login", { method: "POST", body: "{}" });
    }
    await signIn();
    await expect(getEditorSession()).resolves.toMatchObject({
      data: { session_id: sessionA },
    });
    const delayed = projectApi
      .duplicate(attempt)
      .catch((error: unknown) => error);
    await Promise.race([
      arrived.promise,
      delayed.then(() => {
        throw new Error(
          "Duplicate finished without reaching the upstream hold",
        );
      }),
    ]);
    login = "b";
    await signIn();
    await expect(getEditorSession()).resolves.toMatchObject({
      data: { session_id: sessionB },
    });
    revoked = true;
    release.resolve();
    expect(await delayed).toMatchObject({ status: 401 });
    expect({
      cookie,
      lateSetCookie,
      events: expired.mock.calls.length,
    }).toEqual({
      cookie: `${SESSION_COOKIE}=b`,
      lateSetCookie: null,
      events: 0,
    });
    await expect(getEditorSession()).resolves.toMatchObject({
      data: { session_id: sessionB },
    });

    const mismatched = await fetch(path, {
      method: "POST",
      headers: { [sessionHeader]: sessionA },
    });
    expect(mismatched.status).toBe(401);
    expect(mismatched.headers.get("cache-control")).toBe("private, no-store");
    expect(mismatched.headers.has("set-cookie")).toBe(false);
    for (const duplicatePath of [
      path,
      path.replace("/duplicate", "/%64uplicate"),
    ]) {
      const missing = await fetch(duplicatePath, { method: "POST" });
      expect(missing.status).toBe(401);
      expect(missing.headers.has("set-cookie")).toBe(false);
    }
    for (const mode of ["unavailable", "malformed"] as const) {
      sessionMode = mode;
      await expect(
        projectApi.duplicate({ ...attempt, sessionId: sessionB }),
      ).rejects.toMatchObject({ status: 503 });
    }
    sessionMode = "current";
    expect(upstreamPosts).toEqual([
      {
        token: "Bearer a",
        match: '"7"',
        internalHeader: undefined,
        body: { request_id: attempt.requestId },
      },
    ]);
    await expect(
      projectApi.duplicate({ ...attempt, sessionId: sessionB }),
    ).rejects.toMatchObject({
      status: 409,
      message: "Source changed",
      payload: { code: "revision_conflict" },
    });
    expect(upstreamPosts).toHaveLength(2);
    expect(expired).not.toHaveBeenCalled();
    expect(cookie).toBe(`${SESSION_COOKIE}=b`);

    await orvalFetch("/api/v1/auth/logout", { method: "POST" });
    expect(cookie).toBeUndefined();
    await signIn();
    await expect(orvalFetch("/api/v1/library", {})).rejects.toMatchObject({
      status: 401,
    });
    expect(cookie).toBeUndefined();
    expect(expired).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await Promise.all([close(proxy), close(backend)]);
  }
});
