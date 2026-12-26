// @vitest-environment happy-dom
import {
  getEditorSession,
  getEditorSettings,
  updateEditorSettings,
} from "@camera-path/api/client/generated/client";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { AuthProvider, useAuth } from "@camera-path/api/identity/auth-provider";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { EDITOR_SETTINGS_SESSION_HEADER } from "@camera-path/api/identity/editor-settings-session";
import { AccentColorSettings } from "@camera-path/feature-appearance/ui/accent-color-settings";
import { RendererSettings } from "@camera-path/feature-renderer-preferences/ui/renderer-settings";
import { GridSettings } from "@camera-path/feature-scene-grid/ui/grid-settings";
import {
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
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { UserSettingsProvider } from "./user-settings-provider";

vi.mock("@camera-path/api/client/generated/client", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@camera-path/api/client/generated/client")
  >()),
  getEditorSession: vi.fn(),
  getEditorSettings: vi.fn(),
  updateEditorSettings: vi.fn(),
}));
const a = {
  user_id: "editor-a",
  username: "a@example.test",
  session_id: "session-a",
};
const b = {
  user_id: "editor-b",
  username: "b@example.test",
  session_id: "session-b",
};
const ok = <T,>(data: T) => ({
  data,
  status: 200 as const,
  headers: new Headers(),
});
const CACHE = "camera-path-editor-settings";
let client: QueryClient;

beforeEach(() => {
  client = new QueryClient();
  vi.resetAllMocks();
  localStorage.clear();
  localStorage.setItem("camera-path-accent-color", "#10243a");
  vi.mocked(getEditorSettings).mockResolvedValue(
    ok({ accent_color: "#654321" }),
  );
  vi.mocked(updateEditorSettings).mockResolvedValue(ok({}));
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function AuthControls() {
  const {
    login,
    logout,
    verify,
    challenge,
    username,
    loading,
    pending,
    error,
  } = useAuth();
  return (
    <>
      <output>{loading ? "Checking session" : (username ?? "Guest")}</output>
      {error && <output>{error.message}</output>}
      <button
        disabled={pending}
        onClick={() => void login(b.username, "fixture").catch(() => {})}
      >
        Sign in
      </button>
      <button disabled={pending} onClick={() => void logout()}>
        Sign out
      </button>
      {challenge && (
        <button
          disabled={pending}
          onClick={() => void verify("000000").catch(() => {})}
        >
          Verify code
        </button>
      )}
    </>
  );
}

function mount(strict = false) {
  const tree = (
    <QueryClientProvider client={client}>
      <AuthProvider>
        <UserSettingsProvider>
          <AuthControls />
          <AccentColorSettings />
          <GridSettings />
          <RendererSettings />
        </UserSettingsProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
  render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  return {
    color: screen.getByLabelText<HTMLInputElement>("Accent color"),
    grid: screen.getByRole<HTMLInputElement>("checkbox", { name: "Show grid" }),
    dpr: screen.getByRole<HTMLSelectElement>("combobox", {
      name: "Gaussian DPR",
    }),
    renderer: screen.getByRole<HTMLInputElement>("checkbox", {
      name: /Use WebGPU renderer/,
    }),
    reset: () =>
      fireEvent.click(screen.getByRole("button", { name: "Reset color" })),
  };
}

it("keeps and saves the newest pending edits only when the initiating session confirms", async () => {
  const session = Promise.withResolvers<ReturnType<typeof ok<typeof a>>>();
  const old = Promise.withResolvers<
    ReturnType<
      typeof ok<{
        show_grid: boolean;
        gaussian_dpr: "system";
        accent_color: string;
      }>
    >
  >();
  vi.mocked(getEditorSession).mockReturnValueOnce(session.promise);
  vi.mocked(getEditorSettings).mockReturnValueOnce(old.promise);
  const { color, grid, dpr, reset } = mount();
  expect(screen.getByText("Checking session")).toBeTruthy();
  fireEvent.change(color, { target: { value: "#2266ee" } });
  fireEvent.click(grid);
  reset();
  expect(color.value).toBe("#c57642");
  expect(grid.checked).toBe(false);
  expect(updateEditorSettings).not.toHaveBeenCalled();
  await act(async () => session.resolve(ok(a)));
  await screen.findByText(a.username);
  await act(async () =>
    old.resolve(
      ok({ show_grid: true, gaussian_dpr: "system", accent_color: "#10243a" }),
    ),
  );
  await waitFor(() => expect(dpr.value).toBe("system"));
  expect(grid.checked).toBe(false);
  expect(color.value).toBe("#c57642");
  expect(updateEditorSettings).toHaveBeenCalledExactlyOnceWith(
    { accent_color: "#c57642", show_grid: false },
    { headers: { [EDITOR_SETTINGS_SESSION_HEADER]: a.session_id } },
  );
});

it("keeps the active renderer until a pending-auth edit can be saved to the confirmed session", async () => {
  const session = Promise.withResolvers<ReturnType<typeof ok<typeof a>>>();
  const saving =
    Promise.withResolvers<
      ReturnType<typeof ok<{ webgpu_tile_renderer: boolean }>>
    >();
  vi.mocked(getEditorSession).mockReturnValueOnce(session.promise);
  vi.mocked(getEditorSettings).mockResolvedValueOnce(
    ok({ webgpu_tile_renderer: false }),
  );
  vi.mocked(updateEditorSettings).mockReturnValueOnce(saving.promise);
  const reload = vi
    .spyOn(window.location, "reload")
    .mockImplementation(() => {});
  const { renderer } = mount();
  fireEvent.click(renderer);
  expect(renderer.checked).toBe(true);
  expect(
    screen.getByText("Checking session before switching renderer…", {
      selector: '[role="status"]',
    }),
  ).toBeTruthy();
  expect(reload).not.toHaveBeenCalled();
  expect(updateEditorSettings).not.toHaveBeenCalled();
  await act(async () => session.resolve(ok(a)));
  expect(renderer.checked).toBe(false);
  expect(renderer.disabled).toBe(true);
  expect(
    screen.getByText("Saving…", { selector: '[role="status"]' }),
  ).toBeTruthy();
  expect(updateEditorSettings).toHaveBeenCalledExactlyOnceWith(
    { webgpu_tile_renderer: true },
    { headers: { [EDITOR_SETTINGS_SESSION_HEADER]: a.session_id } },
  );
  expect(reload).not.toHaveBeenCalled();
  await act(async () => saving.resolve(ok({ webgpu_tile_renderer: true })));
  expect(reload).toHaveBeenCalledOnce();
  expect(
    JSON.parse(localStorage.getItem("camera-path-editor-settings")!),
  ).toEqual({ webgpu_tile_renderer: true });
});

it("keeps a renderer edit local when the initiating check confirms a guest", async () => {
  const session = Promise.withResolvers<ReturnType<typeof ok<typeof a>>>();
  vi.mocked(getEditorSession).mockReturnValueOnce(session.promise);
  const reload = vi
    .spyOn(window.location, "reload")
    .mockImplementation(() => {});
  const { renderer } = mount();
  fireEvent.click(renderer);
  expect(reload).not.toHaveBeenCalled();
  await act(async () => session.reject(new ApiError("Signed out", 401)));
  await screen.findByText("Guest");
  expect(reload).toHaveBeenCalledOnce();
  expect(localStorage.getItem("camera-path-editor-settings")).toBe(
    '{"webgpu_tile_renderer":true}',
  );
  expect(getEditorSettings).not.toHaveBeenCalled();
  expect(updateEditorSettings).not.toHaveBeenCalled();
});

it.each(["while checking", "after failure"])(
  "switches renderer locally when picked %s, without carrying a write across the reload",
  async (timing) => {
    const session = Promise.withResolvers<ReturnType<typeof ok<typeof a>>>();
    vi.mocked(getEditorSession).mockReturnValueOnce(session.promise);
    const reload = vi
      .spyOn(window.location, "reload")
      .mockImplementation(() => {});
    const { renderer } = mount();
    if (timing === "while checking") fireEvent.click(renderer);
    expect(reload).not.toHaveBeenCalled();
    expect(localStorage.getItem(CACHE)).toBeNull();
    await act(async () => session.reject(new ApiError("Unavailable", 503)));
    await screen.findByText("Unavailable");
    if (timing === "after failure") fireEvent.click(renderer);
    expect(reload).toHaveBeenCalledOnce();
    expect(localStorage.getItem(CACHE)).toBe('{"webgpu_tile_renderer":true}');
    expect(getEditorSettings).not.toHaveBeenCalled();
    expect(updateEditorSettings).not.toHaveBeenCalled();

    // A replacement document restores only the preference, not the failed
    // attempt's write intent; later confirmation can read the profile normally.
    cleanup();
    client.clear();
    vi.mocked(getEditorSession).mockRejectedValueOnce(
      new ApiError("Unavailable", 503),
    );
    const afterReload = mount();
    await screen.findByText("Unavailable");
    expect(afterReload.renderer.checked).toBe(true);
    vi.mocked(getEditorSession).mockResolvedValueOnce(ok(b));
    await act(async () =>
      client.refetchQueries({ queryKey: editorSessionQueryKey }),
    );
    await screen.findByText(b.username);
    expect(getEditorSettings).toHaveBeenCalledExactlyOnceWith({
      headers: { [EDITOR_SETTINGS_SESSION_HEADER]: b.session_id },
    });
    expect(updateEditorSettings).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
  },
);

it("keeps only the latest pending renderer pick, including returning to the active renderer", async () => {
  const session = Promise.withResolvers<ReturnType<typeof ok<typeof a>>>();
  vi.mocked(getEditorSession).mockReturnValueOnce(session.promise);
  const reload = vi
    .spyOn(window.location, "reload")
    .mockImplementation(() => {});
  const { renderer } = mount();
  fireEvent.click(renderer);
  expect(renderer.checked).toBe(true);
  fireEvent.click(renderer);
  expect(renderer.checked).toBe(false);
  await act(async () => session.reject(new ApiError("Unavailable", 503)));
  await screen.findByText("Unavailable");
  expect(localStorage.getItem(CACHE)).toBe('{"webgpu_tile_renderer":false}');
  expect(reload).not.toHaveBeenCalled();
  expect(updateEditorSettings).not.toHaveBeenCalled();
  fireEvent.click(renderer);
  expect(reload).toHaveBeenCalledOnce();
});

it("switches locally on a fresh pick after failed session discovery and a rejected password", async () => {
  vi.mocked(getEditorSession).mockRejectedValueOnce(
    new ApiError("Session unavailable", 503),
  );
  const fetch = vi.fn(async () =>
    Response.json({ detail: "Wrong password" }, { status: 401 }),
  );
  vi.stubGlobal("fetch", fetch);
  const reload = vi
    .spyOn(window.location, "reload")
    .mockImplementation(() => {});
  const { renderer } = mount();
  await screen.findByText("Session unavailable");
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByText("Wrong password");
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/\/auth\/login$/),
    expect.objectContaining({ method: "POST" }),
  );
  expect(renderer.disabled).toBe(false);
  expect(renderer.checked).toBe(false);
  expect(reload).not.toHaveBeenCalled();
  expect(localStorage.getItem(CACHE)).toBeNull();

  fireEvent.click(renderer);
  expect(localStorage.getItem(CACHE)).toBe('{"webgpu_tile_renderer":true}');
  expect(reload).toHaveBeenCalledOnce();
  expect(getEditorSettings).not.toHaveBeenCalled();
  expect(updateEditorSettings).not.toHaveBeenCalled();
});

it.each(["login", "verify", "logout"])(
  "blocks the checkbox accessibly only during %s and never flushes a retired choice",
  async (operation) => {
    const startup = Promise.withResolvers<ReturnType<typeof ok<typeof a>>>();
    const response = Promise.withResolvers<Response>();
    vi.mocked(getEditorSession).mockReturnValueOnce(startup.promise);
    const fetch = vi.fn((url: string) => {
      if (url.endsWith(`/auth/${operation}`)) return response.promise;
      if (operation === "verify" && url.endsWith("/auth/login"))
        return Promise.resolve(
          Response.json({ challenge_id: "fixture", expires_in: 300 }),
        );
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetch);
    const reload = vi
      .spyOn(window.location, "reload")
      .mockImplementation(() => {});
    const { renderer } = mount();
    fireEvent.click(renderer);
    expect(renderer.checked).toBe(true);
    if (operation === "verify") {
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
      await screen.findByRole("button", { name: "Verify code" });
      expect(renderer.disabled).toBe(false); // An idle OTP challenge owns no renderer work.
    }
    const button = screen.getByRole("button", {
      name: { login: "Sign in", verify: "Verify code", logout: "Sign out" }[
        operation
      ],
    });
    fireEvent.click(button);
    expect(renderer.disabled).toBe(true);
    expect(renderer.getAttribute("aria-describedby")).toBe(
      screen.getByText(
        "Wait for the authentication request to finish before switching renderers.",
      ).id,
    );
    expect(renderer.checked).toBe(false);
    fireEvent.click(renderer);
    await act(async () => startup.resolve(ok(a)));
    await act(async () =>
      response.resolve(
        Response.json({ detail: "Request rejected" }, { status: 503 }),
      ),
    );
    await screen.findByText("Request rejected");
    expect(renderer.disabled).toBe(false);
    expect(renderer.hasAttribute("aria-describedby")).toBe(false);
    expect(renderer.checked).toBe(false);
    expect(localStorage.getItem(CACHE)).toBeNull();
    expect(reload).not.toHaveBeenCalled();

    fireEvent.click(renderer);
    expect(localStorage.getItem(CACHE)).toBe('{"webgpu_tile_renderer":true}');
    expect(reload).toHaveBeenCalledOnce();
    expect(getEditorSettings).not.toHaveBeenCalled();
    expect(updateEditorSettings).not.toHaveBeenCalled();
  },
);

it.each(["cancel", "invalidate"])(
  "accepts a fresh local renderer pick after bootstrap %s without reviving an earlier one",
  async (retirement) => {
    const startup = Promise.withResolvers<ReturnType<typeof ok<typeof a>>>();
    vi.mocked(getEditorSession).mockReturnValueOnce(startup.promise);
    const reload = vi
      .spyOn(window.location, "reload")
      .mockImplementation(() => {});
    const { renderer } = mount();
    fireEvent.click(renderer);
    expect(renderer.checked).toBe(true);
    await act(async () => {
      if (retirement === "cancel")
        await client.cancelQueries({ queryKey: editorSessionQueryKey });
      else
        await client.invalidateQueries({
          queryKey: editorSessionQueryKey,
          refetchType: "none",
        });
    });
    expect(renderer.checked).toBe(false);
    expect(renderer.disabled).toBe(false);
    expect(localStorage.getItem(CACHE)).toBeNull();
    expect(reload).not.toHaveBeenCalled();
    fireEvent.click(renderer);
    expect(localStorage.getItem(CACHE)).toBe('{"webgpu_tile_renderer":true}');
    expect(reload).toHaveBeenCalledOnce();
    await act(async () =>
      startup.reject(new ApiError("Retired response", 503)),
    );
    expect(reload).toHaveBeenCalledOnce();
    expect(getEditorSettings).not.toHaveBeenCalled();
    expect(updateEditorSettings).not.toHaveBeenCalled();
  },
);

it("keeps the mounted startup check eligible for fresh picks after Strict Mode's rehearsal abort", async () => {
  const rehearsal = Promise.withResolvers<ReturnType<typeof ok<typeof a>>>();
  const startup = Promise.withResolvers<ReturnType<typeof ok<typeof a>>>();
  const session = vi
    .mocked(getEditorSession)
    .mockReturnValueOnce(rehearsal.promise)
    .mockReturnValueOnce(startup.promise);
  const reload = vi
    .spyOn(window.location, "reload")
    .mockImplementation(() => {});
  const { renderer } = mount(true);
  expect(session).toHaveBeenCalledTimes(2);
  expect(session.mock.calls[0]?.[0]?.signal?.aborted).toBe(true);
  fireEvent.click(renderer);
  expect(renderer.checked).toBe(true);
  expect(reload).not.toHaveBeenCalled();
  await act(async () =>
    rehearsal.reject(new ApiError("Retired response", 503)),
  );
  expect(reload).not.toHaveBeenCalled();
  await act(async () => startup.reject(new ApiError("Signed out", 401)));
  expect(reload).toHaveBeenCalledOnce();
  expect(localStorage.getItem(CACHE)).toBe('{"webgpu_tile_renderer":true}');
  expect(getEditorSettings).not.toHaveBeenCalled();
  expect(updateEditorSettings).not.toHaveBeenCalled();
});

it("reports unreadable storage after failure and reconciles a later confirmed profile without adopting the pick", async () => {
  vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
    throw new Error("Unavailable storage");
  });
  vi.mocked(getEditorSession).mockRejectedValueOnce(
    new ApiError("Unavailable", 503),
  );
  const reload = vi
    .spyOn(window.location, "reload")
    .mockImplementation(() => {});
  const { color, renderer } = mount();
  await screen.findByText("Unavailable");
  fireEvent.click(renderer);
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Browser storage is required to switch renderers.",
  );
  expect(renderer.checked).toBe(false);
  vi.mocked(getEditorSession).mockResolvedValueOnce(ok(b));
  await act(async () =>
    client.refetchQueries({ queryKey: editorSessionQueryKey }),
  );
  await waitFor(() => expect(color.value).toBe("#654321"));
  expect(updateEditorSettings).not.toHaveBeenCalled();
  expect(reload).not.toHaveBeenCalled();
});

it("keeps renderer changes local when startup is offline instead of waiting for reconnect", async () => {
  onlineManager.setOnline(false);
  vi.mocked(getEditorSession).mockRejectedValueOnce(
    new TypeError("Network unavailable"),
  );
  const reload = vi
    .spyOn(window.location, "reload")
    .mockImplementation(() => {});
  try {
    const { renderer } = mount();
    await screen.findByText("Network unavailable");
    fireEvent.click(renderer);
    expect(reload).toHaveBeenCalledOnce();
    expect(updateEditorSettings).not.toHaveBeenCalled();
    expect(getEditorSettings).not.toHaveBeenCalled();
  } finally {
    cleanup();
    onlineManager.setOnline(true);
  }
});

it.each([
  "401",
  "503",
  "sign-in",
  "sign-out",
  "invalidate",
  "invalidate then fail",
  "cancel and refetch",
  "cancel without revert",
  "replace with guest",
  "expire",
])(
  "does not transfer pending edits to a later session after %s",
  async (transition) => {
    const old = Promise.withResolvers<ReturnType<typeof ok<typeof a>>>();
    const attempt = vi
      .mocked(getEditorSession)
      .mockReturnValueOnce(old.promise);
    if (["sign-in", "401", "cancel and refetch"].includes(transition))
      attempt.mockResolvedValueOnce(ok(b));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/auth/login"))
          return Response.json({ expires_in: 3600 });
        if (url.endsWith("/auth/logout"))
          return new Response(null, { status: 204 });
        throw new Error(`Unexpected request: ${url}`);
      }),
    );
    const reload = vi
      .spyOn(window.location, "reload")
      .mockImplementation(() => {});
    const { color, renderer, reset } = mount();
    if (transition !== "401" && transition !== "503") fireEvent.click(renderer);
    reset();
    expect(color.value).toBe("#c57642");
    if (transition === "sign-in") {
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    } else if (transition === "sign-out") {
      fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
      await screen.findByText("Guest");
    } else if (
      transition === "invalidate" ||
      transition === "invalidate then fail"
    ) {
      act(() => {
        void client.invalidateQueries({ queryKey: editorSessionQueryKey });
      });
    } else if (transition === "cancel and refetch") {
      await act(async () => {
        await client.cancelQueries({ queryKey: editorSessionQueryKey });
        await client.refetchQueries({ queryKey: editorSessionQueryKey });
      });
    } else if (transition === "cancel without revert") {
      await act(async () =>
        client.cancelQueries(
          { queryKey: editorSessionQueryKey },
          { revert: false },
        ),
      );
    } else if (transition === "replace with guest") {
      act(() => client.setQueryData(editorSessionQueryKey, null));
    } else if (transition === "expire") {
      act(() => window.dispatchEvent(new Event("camera-path-auth-expired")));
      await screen.findByText("Guest");
    } else {
      await act(async () =>
        old.reject(new ApiError("Session unavailable", Number(transition))),
      );
      await screen.findByText(
        transition === "401" ? "Guest" : "Session unavailable",
      );
      if (transition === "401") {
        fireEvent.change(color, { target: { value: "#2266ee" } });
        expect(color.value).toBe("#2266ee");
        fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
      }
    }
    if (
      [
        "invalidate then fail",
        "replace with guest",
        "cancel without revert",
      ].includes(transition)
    ) {
      await act(async () => old.reject(new ApiError("Retired response", 503)));
    } else {
      await act(async () => old.resolve(ok(a)));
    }
    if (transition === "invalidate") await screen.findByText(a.username);
    if (
      transition === "invalidate then fail" ||
      transition === "replace with guest"
    )
      await screen.findByText("Retired response");
    if (!["sign-in", "401", "cancel and refetch"].includes(transition)) {
      act(() => client.setQueryData(editorSessionQueryKey, b));
    }
    await screen.findByText(b.username);
    if (transition === "sign-out" || transition === "expire") {
      // Replacing public cache data after a credential boundary cannot by
      // itself confirm a new personal settings scope.
      expect(color.value).toBe("#c57642");
      expect(getEditorSettings).not.toHaveBeenCalled();
      attempt.mockResolvedValueOnce(ok(b));
      await act(async () =>
        client.refetchQueries({ queryKey: editorSessionQueryKey }),
      );
    }
    await waitFor(() => expect(color.value).toBe("#654321"));
    expect(updateEditorSettings).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(localStorage.getItem(CACHE)).toBeNull();
  },
);
