// @vitest-environment happy-dom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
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
  it.each(["commands", "picker"])(
    "reveals keyboard-active rows with minimal list scroll in the %s",
    (mode) => {
      const items = [
        { id: "first", label: "First" },
        { id: "second", label: "Second" },
        { id: "third", label: "Third" },
      ];
      const pickingItems = mode === "picker";
      render(
        <CommandPalette
          commands={
            pickingItems
              ? [
                  {
                    id: "pick",
                    label: "Cloud: Remove",
                    items,
                    onSelectItem: vi.fn(),
                    emptyMessage: "No clouds.",
                  },
                ]
              : items.map((item) => ({ ...item, onSelect: vi.fn() }))
          }
        />,
      );
      const search = screen.getByRole("combobox");
      act(() => search.focus());
      if (pickingItems) fireEvent.keyDown(search, { key: "Enter" });

      const list = screen.getByRole("listbox");
      const rows = screen.getAllByRole("option");
      vi.spyOn(list, "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, 100, 160, 72),
      );
      vi.spyOn(list, "clientTop", "get").mockReturnValue(1);
      vi.spyOn(list, "clientHeight", "get").mockReturnValue(70);
      rows.forEach((row, index) => {
        vi.spyOn(row, "getBoundingClientRect").mockImplementation(
          () =>
            new DOMRect(
              0,
              101 + (pickingItems ? 12 : 0) + index * 28 - list.scrollTop,
              160,
              28,
            ),
        );
      });

      fireEvent.keyDown(search, { key: "ArrowDown" });
      expect(rows[1].getAttribute("aria-selected")).toBe("true");
      expect(list.scrollTop).toBe(0);
      const pointer = { clientX: 20, clientY: 145 };
      if (pickingItems) fireEvent.mouseMove(list, pointer);
      else fireEvent.mouseMove(rows[1], pointer);
      fireEvent.keyDown(search, { key: "ArrowDown" });
      expect(rows[2].getAttribute("aria-selected")).toBe("true");
      const scrollAtBottom = pickingItems ? 26 : 14;
      expect(list.scrollTop).toBe(scrollAtBottom);
      fireEvent.mouseOver(rows[1], pointer);
      fireEvent.mouseMove(rows[1], pointer);
      expect(rows[2].getAttribute("aria-selected")).toBe("true");

      fireEvent.keyDown(search, { key: "ArrowUp" });
      expect(list.scrollTop).toBe(scrollAtBottom);
      fireEvent.keyDown(search, { key: "ArrowUp" });
      expect(rows[0].getAttribute("aria-selected")).toBe("true");
      const scrollAtTop = pickingItems ? 12 : 0;
      expect(list.scrollTop).toBe(scrollAtTop);
      expect(document.activeElement).toBe(search);

      fireEvent.mouseOver(rows[2], pointer);
      expect(rows[0].getAttribute("aria-selected")).toBe("true");
      fireEvent.mouseMove(rows[2], { ...pointer, clientX: 26 });
      expect(rows[2].getAttribute("aria-selected")).toBe("true");
      expect(list.scrollTop).toBe(scrollAtTop);
    },
  );

  it("selects the first command on reopen and accepts fresh hover", () => {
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
    const removeOption = () =>
      screen.getByRole("option", { name: "Remove cloud" });
    const pointer = { clientX: 20, clientY: 45 };
    fireEvent.mouseMove(removeOption(), pointer);
    expect(removeOption().getAttribute("aria-selected")).toBe("true");

    fireEvent.blur(search);
    fireEvent.focus(search);
    expect(
      screen
        .getByRole("option", { name: "Add cloud" })
        .getAttribute("aria-selected"),
    ).toBe("true");
    // Closing unmounted the results before the mouse could leave the row.
    fireEvent.mouseMove(removeOption(), pointer);
    expect(removeOption().getAttribute("aria-selected")).toBe("true");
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
