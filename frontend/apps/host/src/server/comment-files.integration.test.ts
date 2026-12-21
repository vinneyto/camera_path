import { GET } from "@/app/api/v1/[...path]/route";
import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";

const backend = process.env.CP_TEST_COMMENT_FILE_BACKEND;

afterEach(() => vi.unstubAllEnvs());

// Driven by the isolated backend HTTP fixture with CP_TEST_COOKIE_PROXY=1.
it.runIf(!!backend)(
  "retains private original and thumbnail access through the editor cookie",
  async () => {
    vi.stubEnv("CAMERA_PATH_BACKEND_URL", backend);
    const threadPath = process.env.CP_TEST_COMMENT_THREAD_PATH!;
    const originalPath = process.env.CP_TEST_COMMENT_FILE_PATH!;
    const thumbnailPath = process.env.CP_TEST_COMMENT_THUMBNAIL_PATH!;
    const session = process.env.CP_TEST_COMMENT_FILE_TOKEN!;
    const get = (path: string, authenticated: boolean) =>
      GET(
        new NextRequest(`https://camera-path.example${path}`, {
          headers: authenticated
            ? { cookie: `camera-path-session=${session}` }
            : {},
        }),
      );

    for (const path of [threadPath, originalPath, thumbnailPath]) {
      expect((await get(path, false)).status).toBe(401);
    }
    const thread = await get(threadPath, true);
    expect(thread.status).toBe(200);
    const saved = await thread.json();
    expect(saved.messages[0].file_attachments[0].download_url).toBe(
      originalPath,
    );

    const original = await get(originalPath, true);
    expect(original.status).toBe(200);
    expect(original.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
    expect(original.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(original.headers.get("x-content-type-options")).toBe("nosniff");
    expect(original.headers.get("cache-control")).toBe("no-store");
    expect(await original.text()).toMatch(/^%PDF-1\.7/);

    const thumbnail = await get(thumbnailPath, true);
    expect(thumbnail.status).toBe(200);
    expect(thumbnail.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await thumbnail.arrayBuffer()).slice(0, 4)).toEqual(
      Uint8Array.from([137, 80, 78, 71]),
    );
  },
  15_000,
);
