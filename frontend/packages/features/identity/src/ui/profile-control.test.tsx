import { UserSettingsProvider } from "@host/providers/user-settings-provider";
import { Checkbox } from "@camera-path/ui-kit";
import { ThemeProvider } from "@camera-path/ui-kit/theme/theme-provider";
// @vitest-environment happy-dom
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { ProfileControl } from "@camera-path/feature-identity/ui/profile-control";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <AuthProvider>
        <ThemeProvider>
          <UserSettingsProvider>
            <>
              <ProfileControl />
            </>
          </UserSettingsProvider>
        </ThemeProvider>
      </AuthProvider>
    </QueryClientProvider>,
  );
  return client;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

it("issues a scoped API key, copies it, and revokes it from the editor profile", async () => {
  const key = {
    id: "fixture-id",
    name: "Local Mac",
    role: "worker",
    created_at: 0,
    expires_at: 30 * 86400,
    allow_destructive: false,
  };
  const secret = "fixture-worker-key";
  let active = false;
  const clipboard = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockResolvedValue();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, options: RequestInit) => {
      if (url.endsWith("/auth/method"))
        return Response.json({ method: "password" });
      if (url.endsWith("/session"))
        return Response.json({ username: "leo@example.com" });
      if (url.endsWith("/api-keys")) {
        if (options.method === "GET") return Response.json(active ? [key] : []);
        expect(JSON.parse(String(options.body))).toEqual({
          name: key.name,
          role: key.role,
          allow_destructive: false,
        });
        active = true;
        return Response.json({ ...key, api_key: secret }, { status: 201 });
      }
      if (url.endsWith(`/api-keys/${key.id}`)) {
        expect(options.method).toBe("DELETE");
        active = false;
        return new Response(null, { status: 204 });
      }
      throw new Error(url);
    }),
  );
  const client = mount();
  fireEvent.click(await screen.findByRole("button", { name: "API keys" }));
  await screen.findByText("No API keys yet.");
  render(<Checkbox aria-label="Reference checkbox" />);
  const permission = screen.getByRole<HTMLInputElement>("checkbox", {
    name: "Allow deletions and project resets",
  });
  expect(permission.className).toBe(
    screen.getByRole("checkbox", { name: "Reference checkbox" }).className,
  );
  expect(permission.checked).toBe(false);
  fireEvent.click(permission);
  expect(new FormData(permission.form!).get("allow_destructive")).toBe("on");
  fireEvent.change(screen.getByLabelText("Key name"), {
    target: { value: key.name },
  });
  fireEvent.change(screen.getByLabelText("Key role"), {
    target: { value: key.role },
  });
  expect(
    screen.queryByRole("checkbox", {
      name: "Allow deletions and project resets",
    }),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Create API key" }));
  expect(await screen.findByDisplayValue(secret)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Copy key" }));
  await screen.findByRole("button", { name: "Copied" });
  expect(clipboard).toHaveBeenCalledWith(secret);
  fireEvent.click(
    await screen.findByRole("button", { name: `Revoke ${key.name}` }),
  );
  await waitFor(() => expect(screen.queryByDisplayValue(secret)).toBeNull());
  await waitFor(() =>
    expect(screen.queryByText("Local Mac · worker")).toBeNull(),
  );
  clipboard.mockRestore();
  client.clear();
});

it("keeps the sign-in modal open until a correct email code, then shows the editor account", async () => {
  let verified = false;
  const requests: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, options: RequestInit) => {
      requests.push(url);
      if (url.endsWith("/auth/method"))
        return Response.json({ method: "password" });
      if (url.endsWith("/session"))
        return verified
          ? Response.json({ username: "leo@example.com" })
          : Response.json({}, { status: 401 });
      if (url.endsWith("/login")) {
        expect(JSON.parse(options.body as string)).toEqual({
          username: "leo@example.com",
          password: "secret password",
        });
        return Response.json({
          challenge_id: "pending",
          expires_in: 300,
          resend_after: 0,
        });
      }
      if (url.endsWith("/resend"))
        return Response.json({
          challenge_id: "pending",
          expires_in: 300,
          resend_after: 60,
        });
      if (url.endsWith("/verify")) {
        const body = JSON.parse(options.body as string);
        expect(body.challenge_id).toBe("pending");
        if (body.code !== "123456")
          return Response.json(
            { detail: "Invalid or expired code" },
            { status: 401 },
          );
        verified = true;
        return Response.json({ expires_in: 28800 });
      }
      throw new Error(url);
    }),
  );
  const client = mount();
  const profile = screen.getByRole("button", {
    name: "Sign in",
  }) as HTMLButtonElement;
  await waitFor(() => expect(profile.disabled).toBe(false));
  fireEvent.click(profile);
  await screen.findByLabelText("Email");
  expect(screen.queryByRole("link", { name: "Change password" })).toBeNull();
  fireEvent.change(screen.getByLabelText("Email"), {
    target: { value: "leo@example.com" },
  });
  fireEvent.change(screen.getByLabelText("Password"), {
    target: { value: "secret password" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  const code = await screen.findByLabelText("Email code");
  expect(screen.queryByLabelText("Password")).toBeNull();
  expect(screen.getByRole("dialog")).toBeTruthy();
  fireEvent.change(code, { target: { value: "000000" } });
  fireEvent.click(screen.getByRole("button", { name: "Verify code" }));
  await screen.findByRole("alert");
  expect(verified).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Resend code" }));
  await waitFor(() =>
    expect(requests.some((url) => url.endsWith("/resend"))).toBe(true),
  );
  await screen.findByRole("button", { name: /Resend in/ });
  fireEvent.change(code, { target: { value: "123456" } });
  await waitFor(() =>
    expect(
      (screen.getByRole("button", { name: "Verify code" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false),
  );
  fireEvent.click(screen.getByRole("button", { name: "Verify code" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(verified).toBe(true);
  expect(
    (await screen.findByRole("link", { name: "Change password" })).getAttribute(
      "href",
    ),
  ).toBe("/change-password");
  client.clear();
});

it("clears a pending challenge when the dialog is cancelled", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith("/auth/method"))
        return Response.json({ method: "password" });
      if (url.endsWith("/session")) return Response.json({}, { status: 401 });
      return Response.json({
        challenge_id: "pending",
        expires_in: 300,
        resend_after: 60,
      });
    }),
  );
  const client = mount();
  const profile = screen.getByRole("button", {
    name: "Sign in",
  }) as HTMLButtonElement;
  await waitFor(() => expect(profile.disabled).toBe(false));
  fireEvent.click(profile);
  fireEvent.change(await screen.findByLabelText("Email"), {
    target: { value: "leo@example.com" },
  });
  fireEvent.change(screen.getByLabelText("Password"), {
    target: { value: "secret password" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByLabelText("Email code");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(profile);
  await screen.findByLabelText("Email");
  expect(screen.queryByLabelText("Email code")).toBeNull();
  expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe(
    "",
  );
  await act(async () => client.clear());
});

it("shows the signed-in account, retains it on logout failure and returns to sign-in after logout", async () => {
  let signedIn = true;
  let failLogout = true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith("/auth/method"))
        return Response.json({ method: "password" });
      if (url.endsWith("/session"))
        return signedIn
          ? Response.json({ username: "leo@example.com" })
          : Response.json({}, { status: 401 });
      if (url.endsWith("/logout")) {
        if (failLogout)
          return Response.json(
            { detail: "Sign out unavailable" },
            { status: 503 },
          );
        signedIn = false;
        return new Response(null, { status: 204 });
      }
      return Response.json({
        webgpu_tile_renderer: false,
        show_grid: true,
        gaussian_dpr: 1,
      });
    }),
  );
  const client = mount();
  expect(await screen.findByText("leo@example.com")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Sign out unavailable",
  );
  expect(screen.getByText("leo@example.com")).toBeTruthy();
  failLogout = false;
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  await screen.findByRole("button", { name: "Sign in" });
  expect(screen.queryByText("leo@example.com")).toBeNull();
  client.clear();
});

it("uses Authentik from the CLI authorize page without exposing a password form", async () => {
  const returnPath = "/cli/authorize?user_code=ABCD-2345";
  const authorizeUrl =
    "https://idp.example.test/application/o/authorize/?state=state";
  window.history.replaceState({}, "", returnPath);
  const navigate = vi
    .spyOn(window.location, "assign")
    .mockImplementation(() => {});
  const start = vi.fn();
  let upstreamAvailable = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/v1/auth/method")
        return Response.json({ method: "authentik" });
      if (path === "/api/v1/auth/session")
        return new Response(null, { status: 401 });
      expect(path).toBe("/api/v1/auth/authentik/start");
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("content-type")).toBe(
        "application/json",
      );
      start(JSON.parse(String(init?.body)));
      return upstreamAvailable
        ? Response.json({ authorize_url: authorizeUrl })
        : Response.json({ detail: "backend detail" }, { status: 502 });
    }),
  );
  const client = mount();
  const button = await screen.findByRole("button", {
    name: "Sign in with Authentik",
  });
  expect(screen.queryByLabelText("Email")).toBeNull();
  expect(screen.queryByLabelText("Password")).toBeNull();
  fireEvent.click(button);
  expect(
    await screen.findByText("Could not start sign-in. Try again."),
  ).toBeTruthy();
  expect(navigate).not.toHaveBeenCalled();
  upstreamAvailable = true;
  fireEvent.click(button);
  await waitFor(() =>
    expect(navigate).toHaveBeenCalledExactlyOnceWith(authorizeUrl),
  );
  expect(start.mock.calls).toEqual([
    [{ return_path: returnPath }],
    [{ return_path: returnPath }],
  ]);
  client.clear();
});

it("keeps API keys and sign-out for an Authentik editor without loading Telegram or offering local password changes", async () => {
  const fetchMock = vi.fn(async (path: string) => {
    if (path === "/api/v1/auth/method")
      return Response.json({ method: "authentik" });
    if (path === "/api/v1/auth/session")
      return Response.json({ username: "editor@example.test" });
    return Response.json({
      webgpu_tile_renderer: false,
      show_grid: true,
      gaussian_dpr: 1,
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  const client = mount();
  await screen.findByText("editor@example.test");
  await waitFor(() =>
    expect(client.getQueryData(["auth-method"])).toBe("authentik"),
  );
  expect(screen.getByRole("button", { name: "API keys" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Change password" })).toBeNull();
  expect(screen.queryByText(/Telegram/)).toBeNull();
  expect(fetchMock.mock.calls.some(([path]) => path.includes("telegram"))).toBe(
    false,
  );
  client.clear();
});

it("does not fall back to password sign-in if the method cannot be verified", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path === "/api/v1/auth/method")
        return Response.json({ method: "unknown" });
      return new Response(null, { status: 401 });
    }),
  );
  const client = mount();
  expect(await screen.findByRole("button", { name: "Retry" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  expect(screen.queryByLabelText("Password")).toBeNull();
  client.clear();
});
