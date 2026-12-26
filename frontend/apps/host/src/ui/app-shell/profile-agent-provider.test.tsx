// @vitest-environment happy-dom
import { AuthProvider, useAuth } from "@camera-path/api";
import { slots } from "@camera-path/feature-agent-provider";
import { SlotProvider } from "@camera-path/slots";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProfileMenu } from "./profile-menu";

const path = "/api/v1/admin/agent-provider";
const authPath = "/api/v1/auth/session";
const editor = {
  user_id: "synthetic-editor",
  username: "local editor",
  session_id: "00000000-0000-4000-8000-000000000001",
};
const replacement = {
  ...editor,
  session_id: "00000000-0000-4000-8000-000000000002",
};
const secret = "synthetic-candidate-do-not-display";
const savedConfig = (model = "gpt-6.2-sol", has_api_key = true) => ({
  provider: "openai",
  model,
  reasoning_effort: "medium",
  has_api_key,
});
const fetchMock = vi.fn<typeof fetch>();

function CredentialControls() {
  const { logout, login } = useAuth();
  return (
    <>
      <button onClick={() => void logout()}>Fixture sign out</button>
      <button onClick={() => void login("local editor", "synthetic-password")}>
        Fixture sign in
      </button>
    </>
  );
}

function mountSettings() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <AuthProvider>
        <SlotProvider features={[slots]}>
          <ProfileMenu showLabel />
          <CredentialControls />
        </SlotProvider>
      </AuthProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Profile & settings" }));
  return client;
}

async function selectAgentProvider() {
  fireEvent.click(await screen.findByRole("tab", { name: "Agent provider" }));
}

function agentRequests() {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).startsWith(path))
    .map(([url, init]) => ({
      path: String(url),
      method: init?.method,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      session: new Headers(init?.headers).get(
        "X-Camera-Path-Agent-Provider-Session",
      ),
      signal: init?.signal,
    }));
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(window, "matchMedia").mockImplementation(
    () =>
      ({
        matches: true,
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList,
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("does not show admin settings or issue admin calls before or without confirmed auth", async () => {
  const session = Promise.withResolvers<Response>();
  fetchMock.mockReturnValueOnce(session.promise);
  mountSettings();
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  expect(screen.queryByRole("tab", { name: "Agent provider" })).toBeNull();
  expect(agentRequests()).toEqual([]);
  await act(async () => session.resolve(Response.json({}, { status: 401 })));
  expect(screen.queryByRole("tab", { name: "Agent provider" })).toBeNull();
  expect(agentRequests()).toEqual([]);
});

it("loads the saved model, replaces the key explicitly, preserves it on model-only save, and removes it explicitly", async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json(editor))
    .mockResolvedValueOnce(Response.json(savedConfig()))
    .mockResolvedValueOnce(Response.json(savedConfig("gpt-6.1-terra")))
    .mockResolvedValueOnce(Response.json(savedConfig("gpt-6-luna")))
    .mockResolvedValueOnce(Response.json(savedConfig("gpt-6-luna", false)));
  const client = mountSettings();
  await screen.findByRole("tab", { name: "Agent provider" });
  expect(agentRequests()).toEqual([]);
  await selectAgentProvider();
  const model = await screen.findByLabelText<HTMLSelectElement>("Model");
  const key = screen.getByLabelText<HTMLInputElement>("OpenAI API key");
  expect(Array.from(model.options).map((option) => option.value)).toEqual([
    "gpt-6.2-sol",
    "gpt-6.1-terra",
    "gpt-6-luna",
  ]);
  expect(model.value).toBe("gpt-6.2-sol");
  expect(screen.getByText("Medium")).toBeTruthy();
  expect(screen.getByText("API key saved")).toBeTruthy();
  expect(key.type).toBe("password");
  expect(key.value).toBe("");
  fireEvent.change(model, { target: { value: "gpt-6.1-terra" } });
  fireEvent.input(key, { target: { value: secret } });
  fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
  await screen.findByText("Settings saved.");
  expect(key.value).toBe("");
  expect(document.body.textContent).not.toContain(secret);
  fireEvent.change(model, { target: { value: "gpt-6-luna" } });
  fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
  await screen.findByText("Settings saved.");
  fireEvent.input(key, { target: { value: "   " } });
  fireEvent.click(screen.getByRole("button", { name: "Remove saved key" }));
  await screen.findByText("No API key saved");
  expect(key.value).toBe("");
  expect(
    agentRequests().map(({ path, method, body, session }) => ({
      path,
      method,
      body,
      session,
    })),
  ).toEqual([
    { path, method: "GET", body: undefined, session: editor.session_id },
    {
      path,
      method: "PUT",
      body: { model: "gpt-6.1-terra", api_key: secret },
      session: editor.session_id,
    },
    {
      path,
      method: "PUT",
      body: { model: "gpt-6-luna" },
      session: editor.session_id,
    },
    {
      path,
      method: "PUT",
      body: { model: "gpt-6-luna", api_key: null },
      session: editor.session_id,
    },
  ]);
  expect(client.getMutationCache().getAll()).toEqual([]);
  expect(
    JSON.stringify(
      client
        .getQueryCache()
        .getAll()
        .map(({ state }) => state.data),
    ),
  ).not.toContain(secret);
  expect(localStorage.length).toBe(0);
  expect(sessionStorage.length).toBe(0);
});

describe.each(["Save settings", "Test connection"])("%s", (action) => {
  it.each([
    ["whitespace only", "   "],
    ["embedded whitespace", "synthetic\tkey"],
    ["non-ASCII", "synthetic-é"],
    ["ASCII control characters", "synthetic-\x7f"],
    ["over 4096 characters", "x".repeat(4097)],
  ])(
    "rejects an API key with %s without sending a request",
    async (_, value) => {
      fetchMock
        .mockResolvedValueOnce(Response.json(editor))
        .mockResolvedValueOnce(Response.json(savedConfig()));
      mountSettings();
      await selectAgentProvider();
      fireEvent.change(await screen.findByLabelText("Model"), {
        target: { value: "gpt-6-luna" },
      });
      const key = screen.getByLabelText<HTMLInputElement>("OpenAI API key");
      fireEvent.input(key, { target: { value } });
      fireEvent.click(screen.getByRole("button", { name: action }));

      expect(agentRequests().map(({ method }) => method)).toEqual(["GET"]);
      expect(screen.getByRole("alert").textContent).toBe(
        "Enter an API key of 1–4096 printable ASCII characters with no whitespace.",
      );
      expect(key.getAttribute("aria-invalid")).toBe("true");
      expect(key.value).toBe(value);
      fireEvent.input(key, { target: { value: "" } });
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );
});

it("tests a candidate or saved credential without saving and invalidates connection status when the draft changes", async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json(editor))
    .mockResolvedValueOnce(Response.json(savedConfig()))
    .mockResolvedValueOnce(Response.json({ status: "connected" }))
    .mockResolvedValueOnce(
      Response.json({ status: "connection_failed", detail: secret }),
    );
  const client = mountSettings();
  await selectAgentProvider();
  const model = await screen.findByLabelText<HTMLSelectElement>("Model");
  const key = screen.getByLabelText<HTMLInputElement>("OpenAI API key");
  fireEvent.change(model, { target: { value: "gpt-6-luna" } });
  fireEvent.input(key, { target: { value: secret } });
  fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
  await screen.findByText("Connection successful. Nothing was saved.");
  expect(screen.getByText("API key saved")).toBeTruthy();
  fireEvent.input(key, { target: { value: "" } });
  expect(
    screen.queryByText("Connection successful. Nothing was saved."),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
  await screen.findByText(
    "Could not connect to OpenAI. Check the API key and its access to the selected model, then try again.",
  );
  expect(document.body.textContent).not.toContain(secret);
  expect(agentRequests().map(({ method, body }) => [method, body])).toEqual([
    ["GET", undefined],
    ["POST", { model: "gpt-6-luna", api_key: secret }],
    ["POST", { model: "gpt-6-luna" }],
  ]);
  expect(client.getMutationCache().getAll()).toEqual([]);
});

it("handles an unavailable backend and retries the read without exposing the upstream error", async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json(editor))
    .mockResolvedValueOnce(Response.json({ detail: secret }, { status: 503 }))
    .mockResolvedValueOnce(Response.json(savedConfig("gpt-6.2-sol", false)))
    .mockResolvedValueOnce(Response.json({ detail: secret }, { status: 422 }));
  mountSettings();
  await selectAgentProvider();
  await screen.findByText(
    "Agent provider settings are unavailable on this installation.",
  );
  expect(screen.queryByLabelText("OpenAI API key")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  const key = await screen.findByLabelText("OpenAI API key");
  fireEvent.input(key, { target: { value: secret } });
  fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
  await screen.findByText(
    "Could not save settings. Check the key and try again.",
  );
  expect(document.body.textContent).not.toContain(secret);
});

it("retires an old connection test across close and reopen even if the request ignores abort", async () => {
  const held = Promise.withResolvers<Response>();
  fetchMock
    .mockResolvedValueOnce(Response.json(editor))
    .mockResolvedValueOnce(Response.json(savedConfig()))
    .mockReturnValueOnce(held.promise)
    .mockResolvedValueOnce(Response.json(savedConfig("gpt-6-luna", false)));
  mountSettings();
  await selectAgentProvider();
  const candidate =
    await screen.findByLabelText<HTMLInputElement>("OpenAI API key");
  fireEvent.input(candidate, { target: { value: secret } });
  fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
  fireEvent.click(screen.getByRole("button", { name: "Close dialog" }));
  expect(agentRequests()[1]?.signal?.aborted).toBe(true);
  expect(candidate.value).toBe("");
  fireEvent.click(
    await screen.findByRole("button", { name: "Profile & settings" }),
  );
  await selectAgentProvider();
  expect(
    (await screen.findByLabelText<HTMLInputElement>("OpenAI API key")).value,
  ).toBe("");
  await act(async () => held.resolve(Response.json({ status: "connected" })));
  expect(
    screen.queryByText("Connection successful. Nothing was saved."),
  ).toBeNull();
  expect((screen.getByLabelText("Model") as HTMLSelectElement).value).toBe(
    "gpt-6-luna",
  );
});

it("keeps the admin section out of the mobile detail until selected and retires it on Back", async () => {
  vi.mocked(window.matchMedia).mockImplementation(
    () =>
      ({
        matches: false,
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList,
  );
  fetchMock
    .mockResolvedValueOnce(Response.json(editor))
    .mockResolvedValueOnce(Response.json(savedConfig("gpt-6.2-sol", false)))
    .mockResolvedValueOnce(Response.json({ status: "missing_key" }))
    .mockResolvedValueOnce(
      Response.json({ status: "runtime_unavailable", detail: secret }),
    );
  mountSettings();
  const row = await screen.findByRole("button", { name: "Agent provider" });
  expect(agentRequests()).toEqual([]);
  fireEvent.click(row);
  const candidate =
    await screen.findByLabelText<HTMLInputElement>("OpenAI API key");
  const test = screen.getByRole("button", { name: "Test connection" });
  fireEvent.click(test);
  await screen.findByText("Enter an API key or save one before testing.");
  fireEvent.input(candidate, { target: { value: secret } });
  fireEvent.click(test);
  await screen.findByText(
    "The agent runtime is unavailable. Ask your deployment operator to check the Hermes runtime, then try again.",
  );
  expect(document.body.textContent).not.toContain(secret);
  fireEvent.click(
    screen.getByRole("button", { name: "Back to settings sections" }),
  );
  expect(candidate.value).toBe("");
  expect(row).toBe(document.activeElement);
  expect(screen.queryByLabelText("OpenAI API key")).toBeNull();
  expect(agentRequests().map(({ method }) => method)).toEqual([
    "GET",
    "POST",
    "POST",
  ]);
});

it("synchronously retires a write across logout and same-editor sign in, without expiring the new session on a late 401", async () => {
  const heldSave = Promise.withResolvers<Response>();
  const heldLogout = Promise.withResolvers<Response>();
  fetchMock.mockImplementation(async (url, init) => {
    switch (String(url)) {
      case authPath:
        return Response.json(agentRequests().length ? replacement : editor);
      case path:
        if (init?.method === "PUT") return heldSave.promise;
        return Response.json(
          agentRequests().length === 1
            ? savedConfig()
            : savedConfig("gpt-6-luna", false),
        );
      case "/api/v1/auth/login":
        return Response.json({ expires_in: 60 });
      case "/api/v1/auth/logout":
        return heldLogout.promise;
      default:
        throw new Error("Unexpected request");
    }
  });
  mountSettings();
  const logout = screen.getByRole("button", {
    name: "Fixture sign out",
    hidden: true,
  });
  const login = screen.getByRole("button", {
    name: "Fixture sign in",
    hidden: true,
  });
  await selectAgentProvider();
  fireEvent.input(await screen.findByLabelText("OpenAI API key"), {
    target: { value: secret },
  });
  const save = screen.getByRole("button", { name: "Save settings" });
  fireEvent.click(save);
  act(() => {
    fireEvent.click(logout);
    fireEvent.click(save);
  });
  expect(agentRequests().map(({ method }) => method)).toEqual(["GET", "PUT"]);
  expect(agentRequests()[1]?.signal?.aborted).toBe(true);
  expect(screen.queryByRole("tab", { name: "Agent provider" })).toBeNull();
  await act(async () =>
    heldLogout.resolve(new Response(null, { status: 204 })),
  );
  fireEvent.click(login);
  await selectAgentProvider();
  expect(
    (await screen.findByLabelText<HTMLInputElement>("OpenAI API key")).value,
  ).toBe("");
  expect(agentRequests().at(-1)?.session).toBe(replacement.session_id);
  await act(async () =>
    heldSave.resolve(Response.json({ detail: secret }, { status: 401 })),
  );
  expect(screen.getByRole("tab", { name: "Agent provider" })).toBeTruthy();
  expect(screen.getByText("No API key saved")).toBeTruthy();
  expect(screen.queryByText("Settings saved.")).toBeNull();
});
