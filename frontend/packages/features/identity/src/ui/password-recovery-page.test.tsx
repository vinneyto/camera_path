// @vitest-environment happy-dom
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PasswordRecoveryPage } from "./password-recovery-page";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("requests a code anonymously, confirms the password and returns to normal sign-in", async () => {
  const challenge = "fixture-challenge";
  const confirmation = vi.fn(async (data: Record<string, string>) =>
    data.code === "87654321"
      ? new Response(null, { status: 204 })
      : Response.json({}, { status: 400 }),
  );
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith("/auth/session"))
      return new Response(null, { status: 401 });
    const data = JSON.parse(String(init?.body));
    if (path === "/api/v1/auth/password-reset/request") {
      expect(data).toEqual({
        username: "editor@example.test",
        current_password: "fixture current password",
      });
      return Response.json({ challenge_id: challenge }, { status: 202 });
    }
    if (path === "/api/v1/auth/password-reset/complete")
      return confirmation(data);
    throw new Error(path);
  });
  vi.stubGlobal("fetch", fetchMock);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <AuthProvider>
        <PasswordRecoveryPage />
      </AuthProvider>
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText("Editor email"), {
    target: { value: "editor@example.test" },
  });
  fireEvent.change(screen.getByLabelText("Current or temporary password"), {
    target: { value: "fixture current password" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Request code" }));
  expect((await screen.findByRole("status")).textContent).toContain(
    "If the email and password match",
  );
  fireEvent.change(screen.getByLabelText("Verification code"), {
    target: { value: "12345678" },
  });
  fireEvent.change(screen.getByLabelText("New password"), {
    target: { value: "new fixture password" },
  });
  fireEvent.change(screen.getByLabelText("Confirm new password"), {
    target: { value: "a different fixture password" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save password" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Passwords do not match.",
  );
  expect(confirmation).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("Confirm new password"), {
    target: { value: "new fixture password" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save password" }));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "incorrect or expired",
  );
  fireEvent.change(screen.getByLabelText("Verification code"), {
    target: { value: "87654321" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save password" }));
  await screen.findByText("Password saved. Sign in with your new password.");
  expect(confirmation).toHaveBeenLastCalledWith({
    challenge_id: challenge,
    current_password: "fixture current password",
    new_password: "new fixture password",
    code: "87654321",
  });
  expect(screen.queryByLabelText("New password")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("dialog", { name: "Editor sign in" });
  client.clear();
});
