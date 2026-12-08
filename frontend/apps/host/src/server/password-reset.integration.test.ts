import { readFile } from "node:fs/promises";
import { GET, POST } from "@/app/api/v1/[...path]/route";
import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";

const backend = process.env.CP_TEST_PROXY_BACKEND;
const origin = "https://camera-path.example";

afterEach(() => vi.unstubAllEnvs());

it.runIf(!!backend)(
  "sets the initial password through the Next route and signs in with Telegram MFA",
  async () => {
    vi.stubEnv("CAMERA_PATH_BACKEND_URL", backend);
    vi.stubEnv("NODE_ENV", "production");
    const email = process.env.CP_TEST_PROXY_EMAIL!;
    const temporary = process.env.CP_TEST_PROXY_TEMPORARY_PASSWORD!;
    const mailbox = process.env.CP_TEST_PROXY_MAILBOX!;
    const password = "A new fixture password";
    const auth = `${origin}/api/v1/auth`;

    async function post(path: string, data: object, source = origin) {
      return POST(
        new NextRequest(`${auth}${path}`, {
          method: "POST",
          headers: { origin: source, "Content-Type": "application/json" },
          body: JSON.stringify(data),
        }),
      );
    }

    async function deliveredCode(purpose: string, digits: number) {
      return vi.waitFor(async () => {
        const lines = (await readFile(mailbox, "utf8")).trim().split("\n");
        const [, message] = JSON.parse(lines.at(-1)!) as [string, string];
        const code = message.match(new RegExp(`\\b[0-9]{${digits}}\\b`));
        if (!message.includes(`${purpose} code`) || !code)
          throw new Error(`Waiting for the ${purpose} code`);
        return code[0];
      });
    }

    const rejected = await post(
      "/password-reset/request",
      { username: email },
      "https://foreign.example",
    );
    expect(rejected.status).toBe(403);

    const requested = await post("/password-reset/request", {
      username: email,
      current_password: temporary,
    });
    expect(requested.status).toBe(202);
    expect(requested.headers.get("set-cookie")).toBeNull();
    const { challenge_id } = await requested.json();
    const reset = {
      challenge_id,
      code: await deliveredCode("password change", 8),
      current_password: temporary,
      new_password: password,
    };
    const saved = await vi.waitFor(async () => {
      const response = await post("/password-reset/complete", reset);
      if (response.status === 400)
        throw new Error("Waiting for delivery confirmation");
      return response;
    });
    expect(saved.status).toBe(204);
    expect(await saved.text()).toBe("");
    expect(saved.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await post("/password-reset/complete", reset)).status).toBe(400);
    expect((await GET(new NextRequest(`${auth}/session`))).status).toBe(401);

    const login = await post("/login", { username: email, password });
    expect(login.status).toBe(200);
    const challenge = await login.json();
    expect(challenge).toMatchObject({ delivery_channel: "telegram" });
    expect(challenge.access_token).toBeUndefined();
    expect(login.headers.get("set-cookie")).toContain("Max-Age=0");

    const verified = await post("/verify", {
      challenge_id: challenge.challenge_id,
      code: await deliveredCode("sign-in", 6),
    });
    expect(verified.status).toBe(200);
    expect(Object.keys(await verified.json())).toEqual(["expires_in"]);
    const cookie = verified.headers.get("set-cookie")!;
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=strict");
    const session = await GET(
      new NextRequest(`${auth}/session`, {
        headers: { cookie: cookie.split(";")[0] },
      }),
    );
    expect(await session.json()).toEqual({ username: email });
  },
);
