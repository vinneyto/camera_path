// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CommandPalette } from "./command-palette";
import type { CommandPaletteCommand } from "../types";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("mobile command palette", () => {
  function renderFloatingPalette() {
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const resetCamera = vi.fn();
    const removeCloud = vi.fn();
    render(
      <>
        <div data-testid="scene" />
        <CommandPalette
          floatingOnMobile
          commands={[
            { id: "reset", label: "Reset camera", onSelect: resetCamera },
            {
              id: "remove",
              label: "Remove cloud",
              searchText: "delete",
              items: [
                { id: "first", label: "First instance" },
                { id: "second", label: "Second instance" },
              ],
              onSelectItem: removeCloud,
              emptyMessage: "No clouds.",
            },
          ]}
        />
      </>,
    );
    return { resetCamera, removeCloud };
  }

  it("opens the default list and focuses the field before the launch click bubbles", () => {
    renderFloatingPalette();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("listbox")).toBeNull();
    const focusDuringClick = vi.fn(() => document.activeElement);
    document.addEventListener("click", focusDuringClick, { once: true });
    fireEvent.click(
      screen.getByRole("button", { name: "Open command search" }),
    );

    const input = screen.getByRole("combobox", { name: "Search commands" });
    expect(focusDuringClick.mock.results[0]?.value).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(screen.getAllByRole("option")).toHaveLength(2);
  });

  it("filters existing commands and arguments, supports Back, and collapses after execution", () => {
    const { resetCamera, removeCloud } = renderFloatingPalette();
    fireEvent.click(
      screen.getByRole("button", { name: "Open command search" }),
    );
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "delete" },
    });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    fireEvent.click(screen.getByRole("option", { name: "Remove cloud" }));
    const argumentInput = screen.getByRole("combobox", {
      name: "Search Remove cloud",
    });
    expect(document.activeElement).toBe(argumentInput);
    fireEvent.click(screen.getByRole("button", { name: "Back to commands" }));
    expect(screen.getAllByRole("option")).toHaveLength(2);
    fireEvent.click(screen.getByRole("option", { name: "Remove cloud" }));
    fireEvent.change(argumentInput, { target: { value: "second" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    fireEvent.click(screen.getByRole("option", { name: "Second instance" }));
    expect(removeCloud).toHaveBeenCalledExactlyOnceWith("second");
    expect(screen.queryByRole("combobox")).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "Open command search" }),
    );
    fireEvent.click(screen.getByRole("option", { name: "Reset camera" }));
    expect(resetCamera).toHaveBeenCalledOnce();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("dismisses on outside press, Escape, or Close and resets the search", () => {
    const { resetCamera, removeCloud } = renderFloatingPalette();
    const launcher = () =>
      screen.getByRole("button", { name: "Open command search" });
    fireEvent.click(launcher());
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "reset" },
    });
    fireEvent.pointerDown(screen.getByTestId("scene"));
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.click(launcher());
    expect(screen.getAllByRole("option")).toHaveLength(2);

    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    expect(document.activeElement).toBe(launcher());
    fireEvent.click(launcher());
    fireEvent.click(
      screen.getByRole("button", { name: "Close command search" }),
    );
    expect(document.activeElement).toBe(launcher());
    expect(resetCamera).not.toHaveBeenCalled();
    expect(removeCloud).not.toHaveBeenCalled();
  });
});

describe("CommandPalette", () => {
  it("selects the first command whenever the list opens again", () => {
    render(
      <CommandPalette
        commands={[
          { id: "add", label: "Add cloud", onSelect: vi.fn() },
          { id: "remove", label: "Remove cloud", onSelect: vi.fn() },
        ]}
      />,
    );
    const search = screen.getByRole("combobox");
    fireEvent.focus(search);
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(
      screen
        .getByRole("option", { name: "Remove cloud" })
        .getAttribute("aria-selected"),
    ).toBe("true");

    fireEvent.blur(search);
    fireEvent.focus(search);
    expect(
      screen
        .getByRole("option", { name: "Add cloud" })
        .getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("searches commands and cloud instances, then sends only the selected ID", () => {
    const add = vi.fn();
    const remove = vi.fn();
    const commands: CommandPaletteCommand[] = [
      {
        id: "add",
        label: "Add cloud",
        items: [{ id: "asset-1", label: "Mug" }],
        onSelectItem: add,
        emptyMessage: "No library clouds.",
      },
      {
        id: "remove",
        label: "Remove cloud",
        items: [
          { id: "instance-1", label: "Mug · 1" },
          { id: "instance-2", label: "Mug · 2" },
        ],
        onSelectItem: remove,
        emptyMessage: "No project clouds.",
      },
    ];
    render(<CommandPalette commands={commands} />);

    const search = screen.getByRole("combobox", { name: "Search commands" });
    fireEvent.focus(search);
    fireEvent.change(search, { target: { value: "remove" } });
    expect(screen.queryByRole("option", { name: "Add cloud" })).toBeNull();
    fireEvent.keyDown(search, { key: "Enter" });
    const cloudSearch = screen.getByRole("combobox", {
      name: "Search Remove cloud",
    });
    fireEvent.change(cloudSearch, { target: { value: "2" } });
    fireEvent.keyDown(cloudSearch, { key: "Enter" });
    expect(remove).toHaveBeenCalledExactlyOnceWith("instance-2");
    expect(add).not.toHaveBeenCalled();

    fireEvent.focus(search);
    fireEvent.keyDown(search, { key: "Enter" });
    fireEvent.keyDown(search, { key: "Escape" });
    expect(
      screen.getByRole("combobox", { name: "Search commands" }),
    ).toBeTruthy();
  });

  it("supports a direct command, back navigation, and empty/error states", () => {
    const direct = vi.fn();
    const commands: CommandPaletteCommand[] = [
      { id: "direct", label: "Refresh", onSelect: direct },
      {
        id: "add",
        label: "Add cloud",
        items: [],
        emptyMessage: "Upload a PLY first.",
        onSelectItem: vi.fn(),
      },
    ];
    const { rerender } = render(<CommandPalette commands={commands} />);
    const search = screen.getByRole("combobox");
    fireEvent.focus(search);
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(screen.getByText("Upload a PLY first.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back to commands" }));
    fireEvent.click(screen.getByRole("option", { name: "Refresh" }));
    expect(direct).toHaveBeenCalledOnce();

    rerender(
      <CommandPalette
        commands={[{ ...commands[1], error: "Could not load clouds." }]}
      />,
    );
    fireEvent.focus(screen.getByRole("combobox"));
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    expect(screen.getByRole("alert").textContent).toBe(
      "Could not load clouds.",
    );
  });

  it("marks enabled toggle commands in the list", () => {
    const toggleGrid = vi.fn();
    const { rerender } = render(
      <CommandPalette
        commands={[
          {
            id: "grid",
            label: "Hide grid",
            checked: true,
            onSelect: toggleGrid,
          },
        ]}
      />,
    );
    const search = screen.getByRole("combobox");
    fireEvent.focus(search);
    expect(
      screen.getByRole("option", { name: "Hide grid" }).querySelector("svg"),
    ).not.toBeNull();
    fireEvent.click(screen.getByRole("option", { name: "Hide grid" }));
    expect(toggleGrid).toHaveBeenCalledOnce();

    rerender(
      <CommandPalette
        commands={[
          {
            id: "grid",
            label: "Show grid",
            checked: false,
            onSelect: toggleGrid,
          },
        ]}
      />,
    );
    fireEvent.focus(search);
    expect(
      screen.getByRole("option", { name: "Show grid" }).querySelector("svg"),
    ).toBeNull();
  });
});
