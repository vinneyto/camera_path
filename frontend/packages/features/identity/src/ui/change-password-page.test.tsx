// @vitest-environment happy-dom
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ChangePasswordPage } from "./change-password-page";

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <AuthProvider>
        <ChangePasswordPage />
      </AuthProvider>
    </QueryClientProvider>,
  );
  return client;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("asks guests to sign in and hides both password fields", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) =>
      path === "/api/v1/auth/method"
        ? Response.json({ method: "password" })
        : new Response(null, { status: 401 }),
    ),
  );
  const client = mount();
  await screen.findByText("Sign in to change your password.");
  expect(screen.queryByLabelText("Current password")).toBeNull();
  expect(screen.queryByLabelText("New password")).toBeNull();
  expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
  client.clear();
});

it("submits both passwords in a single authenticated request and keeps the editor signed in", async () => {
  const sent = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/v1/auth/method")
        return Response.json({ method: "password" });
      if (path === "/api/v1/auth/session")
        return Response.json({ username: "editor@example.test" });
      expect(path).toBe("/api/v1/auth/change-password");
      expect(init?.method).toBe("POST");
      sent(JSON.parse(String(init?.body)));
      return Response.json({ expires_in: 28800 });
    }),
  );
  const client = mount();
  fireEvent.change(await screen.findByLabelText("Current password"), {
    target: { value: "fixture current password" },
  });
  fireEvent.change(screen.getByLabelText("New password"), {
    target: { value: "fixture new password" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save password" }));
  await screen.findByText("Password changed.");
  expect(sent).toHaveBeenCalledExactlyOnceWith({
    current_password: "fixture current password",
    new_password: "fixture new password",
  });
  expect(
    (screen.getByLabelText("Current password") as HTMLInputElement).value,
  ).toBe("");
  expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  client.clear();
});

it.each([true, false])(
  "does not render a local form in Authentik mode (signed in: %s)",
  async (signedIn) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path === "/api/v1/auth/method")
          return Response.json({ method: "authentik" });
        expect(path).toBe("/api/v1/auth/session");
        return signedIn
          ? Response.json({ username: "editor@example.test" })
          : new Response(null, { status: 401 });
      }),
    );
    const client = mount();
    expect(
      await screen.findByText("Manage your password in Authentik."),
    ).toBeTruthy();
    expect(screen.queryByLabelText("Current password")).toBeNull();
    expect(screen.queryByLabelText("New password")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save password" })).toBeNull();
    client.clear();
  },
);
