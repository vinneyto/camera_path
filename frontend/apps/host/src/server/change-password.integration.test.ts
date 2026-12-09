import { readFile } from "node:fs/promises";
import { GET, POST } from "@/app/api/v1/[...path]/route";
import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";

const backend = process.env.CP_TEST_PROXY_BACKEND;
const origin = "https://camera-path.example";

afterEach(() => vi.unstubAllEnvs());

it.runIf(!!backend)(
  "signs in with a temporary password and rotates the HttpOnly session on change",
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
    const changed = await post("/change-password", payload, cookie);
    expect(changed.status).toBe(200);
    expect(Object.keys(await changed.json())).toEqual(["expires_in"]);
    const replacement = changed.headers.get("set-cookie")!;
    expect(replacement).toContain("HttpOnly");
    expect(replacement).toContain("Secure");
    expect(replacement).toContain("SameSite=strict");
    expect(replacement.split(";")[0]).not.toBe(cookie);
    expect(await readFile(mailbox, "utf8")).toBe(contents);
    const session = (active: string) =>
      GET(new NextRequest(`${auth}/session`, { headers: { cookie: active } }));
    expect((await session(cookie)).status).toBe(401);
    expect((await session(replacement.split(";")[0])).status).toBe(200);
    expect(
      (await post("/login", { username: email, password: temporary })).status,
    ).toBe(401);
  },
);
