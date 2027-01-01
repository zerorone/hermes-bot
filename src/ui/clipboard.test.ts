// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText } from "./clipboard";

const text = "  **详情**\n\n- item\n";

describe("copyText", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(document, "execCommand");
  });

  it("writes the original text through Tauri without a second Web write", async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
    const web = vi.spyOn(navigator.clipboard, "writeText");

    expect(await copyText(text)).toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      "plugin:clipboard-manager|write_text",
      expect.objectContaining({ text }),
      undefined,
    );
    expect(web).not.toHaveBeenCalled();
  });

  it("falls back to the Web clipboard when the native write fails", async () => {
    const invoke = vi.fn().mockRejectedValue(new Error("denied"));
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
    const web = vi.spyOn(navigator.clipboard, "writeText");

    expect(await copyText(text)).toBe(true);
    expect(invoke).toHaveBeenCalledOnce();
    expect(web).toHaveBeenCalledWith(text);
  });

  it("writes in the browser without loading the native plugin", async () => {
    const load = vi.fn(() => ({ writeText: vi.fn() }));
    vi.resetModules();
    vi.doMock("@tauri-apps/plugin-clipboard-manager", load);
    try {
      const { copyText } = await import("./clipboard");
      const web = vi.spyOn(navigator.clipboard, "writeText");

      expect(await copyText(text)).toBe(true);
      expect(load).not.toHaveBeenCalled();
      expect(web).toHaveBeenCalledWith(text);
    } finally {
      vi.doUnmock("@tauri-apps/plugin-clipboard-manager");
    }
  });

  it("copies the selected text and removes the field when the Web clipboard is denied", async () => {
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    let selected: string | undefined;
    const exec = vi.fn(() => {
      const field = document.querySelector("textarea");
      selected = field?.value.slice(field.selectionStart, field.selectionEnd);
      return true;
    });
    Reflect.set(document, "execCommand", exec);

    expect(await copyText(text)).toBe(true);
    expect(exec).toHaveBeenCalledWith("copy");
    expect(selected).toBe(text);
    expect(document.querySelector("textarea")).toBeNull();
  });

  it("restores focus to the element that started the fallback copy", async () => {
    const button = document.createElement("button");
    document.body.append(button);
    button.focus();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    Reflect.set(
      document,
      "execCommand",
      vi.fn(() => {
        // Browsers move focus into the selected fallback field.
        document.querySelector<HTMLTextAreaElement>("textarea")?.focus();
        return true;
      }),
    );
    try {
      expect(await copyText(text)).toBe(true);
      expect(document.activeElement).toBe(button);
    } finally {
      button.remove();
    }
  });

  it("returns false and removes the field when every write throws", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {
      invoke: vi.fn().mockRejectedValue(new Error("denied")),
    });
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    Reflect.set(document, "execCommand", () => {
      throw new Error("denied");
    });

    await expect(copyText(text)).resolves.toBe(false);
    expect(document.querySelector("textarea")).toBeNull();
  });

  it("returns false when neither a clipboard nor a document is available", async () => {
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("document", undefined);

    await expect(copyText(text)).resolves.toBe(false);
  });
});
