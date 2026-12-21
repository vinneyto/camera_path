import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { GET, POST } from "@/app/api/v1/[...path]/route";
import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";

const backend = process.env.CP_TEST_PROXY_BACKEND;
const origin = "https://camera-path.example";

afterEach(() => vi.unstubAllEnvs());

it.runIf(!!backend)(
  "rotates the HttpOnly session and only forwards reviewed comments for the matching active session",
  async () => {
    vi.stubEnv("CAMERA_PATH_BACKEND_URL", backend);
    vi.stubEnv("NODE_ENV", "production");
    const email = process.env.CP_TEST_PROXY_EMAIL!;
    const temporary = process.env.CP_TEST_PROXY_TEMPORARY_PASSWORD!;
    const mailbox = process.env.CP_TEST_PROXY_MAILBOX!;
    const auth = `${origin}/api/v1/auth`;
    const password = "A new fixture password";

    async function post(
      path: string,
      data: object,
      cookie?: string,
      source = origin,
    ) {
      return POST(
        new NextRequest(`${auth}${path}`, {
          method: "POST",
          headers: {
            origin: source,
            "Content-Type": "application/json",
            ...(cookie ? { cookie } : {}),
          },
          body: JSON.stringify(data),
        }),
      );
    }

    const payload = { current_password: temporary, new_password: password };
    expect(
      (
        await post(
          "/change-password",
          payload,
          undefined,
          "https://foreign.example",
        )
      ).status,
    ).toBe(403);
    expect((await post("/change-password", payload)).status).toBe(401);
    const login = await post("/login", {
      username: email,
      password: temporary,
    });
    expect(login.status).toBe(200);
    const challenge = await login.json();
    expect(challenge).toMatchObject({ delivery_channel: "telegram" });
    expect(challenge.access_token).toBeUndefined();
    expect(login.headers.get("set-cookie")).toContain("Max-Age=0");
    const contents = await readFile(mailbox, "utf8");
    const [, message] = JSON.parse(contents.trim().split("\n").at(-1)!) as [
      string,
      string,
    ];
    const proof = message.match(/\b[0-9]{6}\b/)?.[0];
    expect(proof).toBeTruthy();
    const verified = await post("/verify", {
      challenge_id: challenge.challenge_id,
      code: proof,
    });
    expect(verified.status).toBe(200);
    expect(Object.keys(await verified.json())).toEqual(["expires_in"]);
    const cookie = verified.headers.get("set-cookie")!.split(";")[0];
    const session = (active: string) =>
      GET(new NextRequest(`${auth}/session`, { headers: { cookie: active } }));
    const original = await session(cookie);
    expect(original.status).toBe(200);
    const originalSession = await original.json();
    expect(Object.keys(originalSession).sort()).toEqual([
      "session_id",
      "user_id",
      "username",
    ]);
    const changed = await post("/change-password", payload, cookie);
    expect(changed.status).toBe(200);
    expect(Object.keys(await changed.json())).toEqual(["expires_in"]);
    const replacement = changed.headers.get("set-cookie")!;
    expect(replacement).toContain("HttpOnly");
    expect(replacement).toContain("Secure");
    expect(replacement).toContain("SameSite=strict");
    const replacementCookie = replacement.split(";")[0];
    expect(replacementCookie !== cookie).toBe(true);
    expect(await readFile(mailbox, "utf8")).toBe(contents);
    expect((await session(cookie)).status).toBe(401);
    const renewed = await session(replacementCookie);
    expect(renewed.status).toBe(200);
    const activeSession = await renewed.json();
    expect(activeSession.user_id).toBe(originalSession.user_id);
    expect(activeSession.session_id).not.toBe(originalSession.session_id);

    const project = await POST(
      new NextRequest(`${origin}/api/v1/projects`, {
        method: "POST",
        headers: {
          origin,
          cookie: replacementCookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Reviewed comment fixture" }),
      }),
    );
    expect(project.status).toBe(201);
    const pins = `${origin}/api/v1/projects/${(await project.json()).id}/comment-pins`;
    const snapshot = await GET(new NextRequest(pins));
    const etag = snapshot.headers.get("ETag")!;
    expect(etag).toMatch(/^"\d+"$/);
    const reviewed = (active: string, sessionId: string, text: string) =>
      POST(
        new NextRequest(`${pins}/thread/reviewed-send`, {
          method: "POST",
          headers: {
            origin,
            cookie: active,
            "Content-Type": "application/json",
            "If-Match": etag,
            "X-Camera-Path-Comment-Session": sessionId,
          },
          body: JSON.stringify({
            text,
            position: [1, 2, 3],
            client_message_id: randomUUID(),
          }),
        }),
      );
    for (const active of [cookie, replacementCookie]) {
      const rejected = await reviewed(
        active,
        originalSession.session_id,
        "Do not save",
      );
      expect(rejected.status).toBe(409);
      expect(rejected.headers.get("Set-Cookie")).toBeNull();
    }
    const accepted = await reviewed(
      replacementCookie,
      activeSession.session_id,
      "Save exactly once",
    );
    expect(accepted.status).toBe(201);
    const readback = await GET(new NextRequest(pins));
    expect(readback.headers.get("ETag")).toBe(accepted.headers.get("ETag"));
    expect(
      (await readback.json()).map(({ text }: { text: string }) => text),
    ).toEqual(["Save exactly once"]);
    expect(
      (await post("/login", { username: email, password: temporary })).status,
    ).toBe(401);
  },
);
