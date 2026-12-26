// @vitest-environment happy-dom
import { AuthProvider, useAuth } from "@camera-path/api/identity/auth-provider";
import { EDITOR_SETTINGS_SESSION_HEADER } from "@camera-path/api/identity/editor-settings-session";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { AccentColorSettings } from "@camera-path/feature-appearance/ui/accent-color-settings";
import { RendererSettings } from "@camera-path/feature-renderer-preferences/ui/renderer-settings";
import {
  focusManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { UserSettingsProvider } from "./user-settings-provider";

const sessionA = {
  username: "a@example.test",
  user_id: "editor-a",
  session_id: "session-a",
};
const sessionB = {
  username: "b@example.test",
  user_id: "editor-b",
  session_id: "session-b",
};
const cache = "camera-path-editor-settings";
const rejected = (detail: string, status = 401) =>
  Response.json({ detail }, { status });

function AuthControls() {
  const auth = useAuth();
  return (
    <>
      <output>{auth.loading ? "Checking" : (auth.username ?? "Guest")}</output>
      {auth.error && <output>{auth.error.message}</output>}
      <button
        disabled={auth.pending}
        onClick={() =>
          void auth.login(sessionB.username, "fixture").catch(() => {})
        }
      >
        Sign in
      </button>
      {auth.challenge && (
        <button
          disabled={auth.pending}
          onClick={() => void auth.verify("000000")}
        >
          Verify code
        </button>
      )}
      <button disabled={auth.pending} onClick={() => void auth.logout()}>
        Sign out
      </button>
      <button
        disabled={auth.pending}
        onClick={() =>
          void auth.changePassword({
            current_password: "fixture",
            new_password: "fixture-replacement",
          })
        }
      >
        Rotate password
      </button>
    </>
  );
}

function mount(client: QueryClient) {
  render(
    <QueryClientProvider client={client}>
      <AuthProvider>
        <UserSettingsProvider>
          <AuthControls />
          <AccentColorSettings />
          <RendererSettings />
        </UserSettingsProvider>
      </AuthProvider>
    </QueryClientProvider>,
  );
  return {
    renderer: screen.getByRole<HTMLInputElement>("checkbox", {
      name: /Use WebGPU renderer/,
    }),
    accent: screen.getByLabelText<HTMLInputElement>("Accent color"),
  };
}

function reloadSpy() {
  return vi.spyOn(window.location, "reload").mockImplementation(() => {});
}

async function focus() {
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
}

async function reconnect() {
  await act(async () => {
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
  });
}

afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  { order: "during POST", initial: "unavailable" },
  { order: "after POST", initial: "unavailable" },
  { order: "after POST", initial: "confirmed" },
])(
  "keeps a fresh renderer pick local after a rejected password ($initial startup; old read resolves $order)",
  async ({ order, initial }) => {
    const client = new QueryClient();
    const old = Promise.withResolvers<void>();
    const post = Promise.withResolvers<void>();
    const reads: { credential: string; signal?: AbortSignal | null }[] = [];
    const settings: string[] = [];
    let credential = initial;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/auth/session")) {
        reads.push({ credential, signal: init?.signal });
        if (credential === "unavailable") return rejected("Unavailable", 503);
        if (credential === "confirmed") return Response.json(sessionA);
        if (credential === "guest") return rejected("Signed out");
        // An old-cookie response can complete even if the transport was aborted.
        await old.promise;
        return Response.json(sessionA);
      }
      if (url.endsWith("/auth/login")) {
        await post.promise;
        credential = "guest"; // The proxy clears the cookie on login 401.
        return rejected("Wrong password");
      }
      if (
        credential === "confirmed" &&
        init?.method === "GET" &&
        url.endsWith("/profile/editor-settings")
      ) {
        return Response.json({ accent_color: "#10243a" });
      }
      settings.push(`${init?.method ?? "GET"} ${url}`);
      return rejected("Unexpected settings request", 409);
    });
    vi.stubGlobal("fetch", fetch);
    localStorage.setItem("camera-path-accent-color", "#10243a");
    const reload = reloadSpy();
    const { renderer, accent } = mount(client);
    await screen.findByText(
      initial === "confirmed" ? sessionA.username : "Unavailable",
    );

    credential = "old";
    await focus(); // The normal observer can read before the boundary.
    expect(reads.map((read) => read.credential)).toEqual([initial, "old"]);
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await act(async () => {});
    expect(fetch).toHaveBeenCalledWith(
      expect.stringMatching(/\/auth\/login$/),
      expect.objectContaining({ method: "POST" }),
    );
    expect(renderer.disabled).toBe(true);
    await focus();
    await reconnect();

    if (order === "during POST") await act(async () => old.resolve());
    await act(async () => post.resolve());
    await screen.findByText("Wrong password");
    if (order === "after POST") await act(async () => old.resolve());

    expect(renderer.disabled).toBe(false);
    expect(renderer.checked).toBe(false);
    expect(localStorage.getItem(cache)).toBeNull();
    expect(reload).not.toHaveBeenCalled();
    fireEvent.click(renderer);
    expect(localStorage.getItem(cache)).toBe('{"webgpu_tile_renderer":true}');
    expect(reload).toHaveBeenCalledOnce();
    expect(accent.value).toBe("#10243a");
    expect(settings).toEqual([]); // Neither personal nor shared settings I/O.
    expect(reads.map((read) => read.credential)).toEqual([initial, "old"]);
    expect(reads[1]?.signal?.aborted).toBe(true);
    // Keep public auth cache semantics without reusing its editor authority.
    expect(client.getQueryData(editorSessionQueryKey)).toEqual(
      initial === "confirmed" ? sessionA : undefined,
    );

    await reconnect();
    await screen.findByText("Guest");
    expect(client.getQueryData(editorSessionQueryKey)).toBeNull();
    expect(reads.map((read) => read.credential)).toEqual([
      initial,
      "old",
      "guest",
    ]);
    expect(settings).toEqual([]);
    expect(reload).toHaveBeenCalledOnce();
  },
);

it("keeps polling and direct query fetches out of a held credential request, then resumes polling", async () => {
  vi.useFakeTimers();
  focusManager.setFocused(true);
  const client = new QueryClient();
  const post = Promise.withResolvers<void>();
  const reads: string[] = [];
  let credential = "before";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith("/auth/session")) {
        reads.push(credential);
        return rejected("Signed out");
      }
      if (url.endsWith("/auth/login")) {
        credential = "held";
        await post.promise;
        credential = "after";
        return rejected("Wrong password");
      }
      throw new Error(`Unexpected request: ${url}`);
    }),
  );
  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  try {
    mount(client);
    await tick(1);
    await tick(60_000);
    expect(reads).toEqual(["before", "before"]);
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await tick(1);
    expect(credential).toBe("held");
    await tick(60_000);
    expect(reads).toEqual(["before", "before"]);

    const query = client
      .getQueryCache()
      .find({ queryKey: editorSessionQueryKey });
    // An imperative fetch can bypass the observer's enabled callback.
    await act(async () => {
      await query!.fetch();
    });
    expect(query!.state.fetchStatus).toBe("idle");
    expect(query!.state.data).toBeNull();
    expect(reads).toEqual(["before", "before"]);

    await act(async () => post.resolve());
    await tick(60_001);
    expect(reads).toEqual(["before", "before", "after"]);
  } finally {
    cleanup();
    client.clear();
    vi.useRealTimers();
  }
});

it.each(["login", "verify", "change-password", "logout"] as const)(
  "refreshes only with post-outcome credentials after %s",
  async (operation) => {
    const client = new QueryClient();
    const old = Promise.withResolvers<void>();
    const post = Promise.withResolvers<void>();
    const confirmation = Promise.withResolvers<void>();
    const saving = Promise.withResolvers<void>();
    const reads: { session: string | null; signal?: AbortSignal | null }[] = [];
    const settings: [string, string, unknown][] = [];
    let credential = sessionA as typeof sessionA | null;
    let holdReads = false;
    const offlineStartup = operation === "login";
    const account =
      operation === "change-password"
        ? { ...sessionA, session_id: "rotated-a" }
        : sessionB;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://fixture.test").pathname;
      if (path === "/api/v1/auth/session") {
        const owner = credential;
        reads.push({
          session: owner?.session_id ?? null,
          signal: init?.signal,
        });
        if (offlineStartup && reads.length === 1)
          return rejected("Unavailable", 503);
        if (holdReads && owner !== account) await old.promise;
        if (owner === account) await confirmation.promise;
        return owner ? Response.json(owner) : rejected("Signed out");
      }
      if (operation === "verify" && path === "/api/v1/auth/login") {
        credential = null;
        return Response.json({ challenge_id: "fixture", expires_in: 300 });
      }
      if (path === `/api/v1/auth/${operation}`) {
        await post.promise;
        credential = operation === "logout" ? null : account;
        holdReads = false;
        return operation === "logout"
          ? new Response(null, { status: 204 })
          : Response.json({ expires_in: 3600 });
      }
      if (
        path.endsWith("/profile/editor-settings") ||
        path.endsWith("/profile/settings")
      ) {
        const method = init?.method ?? "GET";
        const binding = new Headers(init?.headers).get(
          EDITOR_SETTINGS_SESSION_HEADER,
        );
        const body: unknown =
          typeof init?.body === "string" ? JSON.parse(init.body) : null;
        settings.push([`${method} ${path}`, binding ?? "", body]);
        if (!binding || binding !== credential?.session_id)
          return rejected("Wrong scope", 409);
        if (method === "GET")
          return Response.json({
            accent_color:
              binding === account.session_id ? "#654321" : "#10243a",
          });
        if (method === "PATCH") {
          if (
            typeof body === "object" &&
            body &&
            "webgpu_tile_renderer" in body
          )
            await saving.promise;
          return Response.json(body);
        }
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetch);
    const reload = reloadSpy();
    const { renderer, accent } = mount(client);
    await screen.findByText(offlineStartup ? "Unavailable" : sessionA.username);
    if (operation === "verify") {
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
      await screen.findByRole("button", { name: "Verify code" });
    }
    settings.length = 0;
    holdReads = true;
    await focus();
    const prior = operation === "verify" ? null : sessionA.session_id;
    expect(reads.map((read) => read.session)).toEqual([
      sessionA.session_id,
      prior,
    ]);
    const button = screen.getByRole("button", {
      name: {
        login: "Sign in",
        verify: "Verify code",
        "change-password": "Rotate password",
        logout: "Sign out",
      }[operation],
    });
    fireEvent.click(button);
    await act(async () => {});
    expect(renderer.disabled).toBe(true);
    expect(reads[1]?.signal?.aborted).toBe(true);
    await reconnect();
    await act(async () => post.resolve());
    expect(reads.map((read) => read.session)).toEqual(
      operation === "logout"
        ? [sessionA.session_id, prior]
        : [sessionA.session_id, prior, account.session_id],
    );
    expect(settings).toEqual([]);
    expect(reload).not.toHaveBeenCalled();
    expect(localStorage.getItem(cache)).toBeNull();
    if (operation === "logout") {
      await screen.findByText("Guest");
      await act(async () => old.resolve());
      expect(client.getQueryData(editorSessionQueryKey)).toBeNull();
      fireEvent.click(renderer);
      expect(settings).toEqual([]);
    } else {
      expect(renderer.disabled).toBe(true);
      await act(async () => confirmation.resolve());
      await screen.findByText(account.username);
      await act(async () => old.resolve());
      expect(client.getQueryData(editorSessionQueryKey)).toEqual(account);
      expect(accent.value).toBe("#654321");
      expect(settings).toEqual([
        ["GET /api/v1/profile/editor-settings", account.session_id, null],
      ]);
      // Reset before the renderer save retires the document on reload.
      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "Reset color" })),
      );
      expect(accent.value).toBe("#c57642");
      expect(settings[1]).toEqual([
        "PATCH /api/v1/profile/editor-settings",
        account.session_id,
        { accent_color: "#c57642" },
      ]);
      fireEvent.click(renderer);
      expect(reload).not.toHaveBeenCalled();
      expect(localStorage.getItem(cache)).toBeNull();
      expect(settings[2]).toEqual([
        "PATCH /api/v1/profile/editor-settings",
        account.session_id,
        { webgpu_tile_renderer: true },
      ]);
      await act(async () => saving.resolve());
      expect(settings).toHaveLength(3);
    }
    expect(localStorage.getItem(cache)).toBe('{"webgpu_tile_renderer":true}');
    expect(reload).toHaveBeenCalledOnce();
  },
);
