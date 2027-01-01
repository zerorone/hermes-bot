// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type MessageKey } from "../i18n";
import { CellCopyButton, useActiveCell } from "./cell-copy";
import { copyText } from "./clipboard";
import { CheckIcon, ClipboardIcon } from "./icons";

vi.mock("./clipboard", () => ({ copyText: vi.fn() }));

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const text = "  **详情**\n\n- [link](https://example.org)\n";
const t = (key: MessageKey) => translate("en", key);

describe("CellCopyButton", () => {
  let host: HTMLDivElement;
  let root: Root;
  const onResult = vi.fn();
  const button = () => host.querySelector<HTMLButtonElement>('button[data-testid="cell-copy"]')!;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.resetAllMocks();
  });

  function render(props: Partial<ComponentProps<typeof CellCopyButton>> = {}) {
    act(() => {
      root.render(<CellCopyButton t={t} text={text} state="idle" onResult={onResult} {...props} />);
    });
  }

  it("copies the original Markdown once on click and reports success", async () => {
    vi.mocked(copyText).mockResolvedValue(true);
    render();
    expect(copyText).not.toHaveBeenCalled();
    await act(async () => button().click());
    expect(copyText).toHaveBeenCalledExactlyOnceWith(text);
    expect(onResult).toHaveBeenCalledExactlyOnceWith(true);
    expect(button().title).toBe("Copy");
    render({ state: "copied" });
    expect(button().title).toBe("Copied");
  });

  it("ignores clicks during a write and allows a retry after failure", async () => {
    let finish!: (ok: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    vi.mocked(copyText).mockReturnValueOnce(pending).mockResolvedValueOnce(true);
    render();
    await act(async () => button().click());
    render({ text: "updated" });
    await act(async () => button().click());
    expect(copyText).toHaveBeenCalledExactlyOnceWith(text);
    expect(onResult).not.toHaveBeenCalled();

    await act(async () => finish(false));
    expect(onResult).toHaveBeenCalledExactlyOnceWith(false);
    render({ state: "failed", text: "updated" });
    expect(button().title).toBe("Could not copy");
    await act(async () => button().click());
    expect(copyText).toHaveBeenLastCalledWith("updated");
    expect(onResult).toHaveBeenLastCalledWith(true);
  });

  it.each([
    ["idle", "chat.copy", ClipboardIcon],
    ["copied", "chat.copied", CheckIcon],
    ["failed", "chat.copyFailed", ClipboardIcon],
  ] as const)("shows the label and icon for %s", (state, key, Icon) => {
    render({ state, t: (key) => key });
    const node = button();
    expect(node.parentElement?.matches(`span.cell-copy[data-state="${state}"]`)).toBe(true);
    expect(node.type).toBe("button");
    expect(node.getAttribute("aria-label")).toBe(key);
    expect(node.title).toBe(key);
    expect(node.innerHTML).toBe(renderToStaticMarkup(<Icon />));
  });

  it.each(["", " \t\n"])("renders nothing for blank text %j", (text) => {
    render({ text });
    expect(host.firstChild).toBeNull();
  });

  it("notifies the caller on focus without copying", () => {
    const onFocus = vi.fn();
    render({ onFocus });
    act(() => button().focus());
    expect(onFocus).toHaveBeenCalledOnce();
    expect(copyText).not.toHaveBeenCalled();
  });
});

describe("useActiveCell", () => {
  let root: Root;
  let cell: ReturnType<typeof useActiveCell>;
  const container = { current: document.createElement("div") };

  function Probe() {
    cell = useActiveCell("chat", [{ id: "a" }, { id: "b" }], container);
    return null;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    root = createRoot(document.createElement("div"));
    act(() => root.render(<Probe />));
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps the outside pointerdown listener across state changes of the active cell", () => {
    const add = vi.spyOn(document, "addEventListener");
    const remove = vi.spyOn(document, "removeEventListener");
    const pointer = (spy: typeof add) =>
      spy.mock.calls.filter(([type]) => type === "pointerdown").length;

    act(() => cell.focus("a"));
    expect(pointer(add)).toBe(1);
    act(() => cell.result("a", true));
    expect(cell.state).toBe("copied");
    act(() => {
      vi.advanceTimersByTime(1600);
    });
    expect(cell.state).toBe("idle");
    expect(cell.id).toBe("a");
    expect(pointer(add)).toBe(1);
    expect(pointer(remove)).toBe(0);
  });

  it("keeps the focused cell active and resets feedback 1.6s after the latest result", () => {
    act(() => cell.focus("a"));
    act(() => cell.result("a", true));
    act(() => cell.focus("a"));
    expect(cell.id).toBe("a");
    expect(cell.state).toBe("copied");
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    act(() => cell.result("a", true));
    act(() => {
      vi.advanceTimersByTime(1599);
    });
    expect(cell.state).toBe("copied");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(cell.state).toBe("idle");
    expect(cell.id).toBe("a");
  });

  it("cancels feedback on switch and unmount, and ignores a late result after reopening", () => {
    act(() => cell.focus("a"));
    act(() => cell.result("a", false));
    const pending = cell.result;
    act(() => cell.focus("b"));
    expect(cell.state).toBe("idle");
    expect(vi.getTimerCount()).toBe(0);
    act(() => cell.focus("a"));
    act(() => pending("a", true));
    expect(cell.state).toBe("idle");
    act(() => cell.result("a", true));
    act(() => root.render(null));
    expect(vi.getTimerCount()).toBe(0);
  });
});
