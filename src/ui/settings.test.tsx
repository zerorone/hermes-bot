/**
 * @vitest-environment happy-dom
 */
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SavedConnection } from "../connections";
import { translate } from "../i18n";
import { openExternal } from "./open-external";
import { Settings } from "./settings";
import type { Updater } from "./useUpdater";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

vi.mock("./open-external", () => ({ openExternal: vi.fn(async () => undefined) }));

const conn = (id: string, name: string): SavedConnection => ({
  id,
  name,
  auth: "password",
  server_url: `https://${id}.example`,
  username: "ada",
  color: "#2a3cc7",
  last_used: 0,
  route: "",
  signed_out: false,
});

function props(overrides: Partial<ComponentProps<typeof Settings>> = {}) {
  const noop = () => undefined;
  return {
    t: (key: Parameters<typeof translate>[1]) => translate("en", key),
    locale: "en",
    setLocale: noop,
    serverUrl: "https://casa.example",
    profile: "default",
    username: "ada",
    authMode: "password",
    onCloudSignIn: async () => "connected",
    debugEnabled: false,
    debugPath: "",
    onDebug: noop,
    notifyEnabled: true,
    onNotify: noop,
    connected: false,
    onClose: noop,
    onSave: async () => undefined,
    ...overrides,
  } as ComponentProps<typeof Settings>;
}

describe("Settings sections", () => {
  let host: HTMLDivElement;
  let root: Root;
  const find = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const click = async (id: string) => act(async () => find(id)!.click());
  const escape = async () =>
    act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
  const resize = async (width: number) =>
    act(async () => {
      window.innerWidth = width;
      window.dispatchEvent(new Event("resize"));
    });
  const typePassword = async () =>
    act(async () => {
      const input = find("settings-password")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "draft",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

  beforeEach(() => {
    window.innerWidth = 1080;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("keeps desktop sections beside one active page and closes on Escape", async () => {
    const onClose = vi.fn();
    const onAccess = vi.fn();
    const onSave = vi.fn();
    await act(async () =>
      root.render(<Settings {...props({ onClose, onAccess, onSave, botName: "Atlas" })} />),
    );
    expect(find("settings-open-general")?.getAttribute("aria-current")).toBe("page");
    expect(find("settings-theme")).not.toBeNull();
    expect(find("settings-access")?.textContent).toContain("Atlas");
    expect(find("settings-access")?.textContent).toContain("side panel");
    await click("settings-open-account");
    expect(find("settings-open-account")?.getAttribute("aria-current")).toBe("page");
    expect(find("settings-theme")).toBeNull();
    expect(find("settings-back")).toBeNull();
    await typePassword();
    await resize(800);
    expect(find("settings-open-general")).toBeNull();
    expect(find("settings-back")).not.toBeNull();
    await resize(801);
    expect((find("settings-password") as HTMLInputElement).value).toBe("draft");
    expect(host.querySelectorAll("form")).toHaveLength(1);
    await click("settings-open-general");
    await click("settings-open-account");
    expect((find("settings-password") as HTMLInputElement).value).toBe("");
    expect(onSave).not.toHaveBeenCalled();
    await escape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps busy account changes in place and clears errors on navigation", async () => {
    let fail!: (reason: Error) => void;
    const onSave = () =>
      new Promise<void>((_, reject) => {
        fail = reject;
      });
    const onClose = vi.fn();
    const onAccess = vi.fn();
    await act(async () =>
      root.render(
        <Settings {...props({ initialSection: "account", onSave, onClose, onAccess })} />,
      ),
    );
    await typePassword();
    await click("settings-save");
    await click("settings-open-general");
    await click("settings-access");
    await escape();
    expect(onClose).not.toHaveBeenCalled();
    expect(onAccess).not.toHaveBeenCalled();
    expect(find("settings-account")).not.toBeNull();
    await act(async () => fail(new Error("Sign-in failed")));
    expect(find("form-error")?.textContent).toBe("Sign-in failed");
    await click("settings-open-general");
    expect(find("form-error")).toBeNull();
    await click("settings-open-account");
    expect((find("settings-password") as HTMLInputElement).value).toBe("");
  });

  it("opens on a narrow list of sections, each in place with a way back", async () => {
    await resize(390);
    const onClose = vi.fn();
    await act(async () => root.render(<Settings {...props({ onClose })} />));
    expect(document.getElementById("settings-title")?.textContent).toBe("Settings");
    expect(find("settings-open-general")?.textContent).toContain("English · ");
    expect(find("settings-theme")).toBeNull();
    expect(find("settings-back")).toBeNull();

    await click("settings-open-general");
    expect(document.getElementById("settings-title")?.textContent).toBe("General");
    expect(find("settings-theme")).not.toBeNull();
    expect(find("settings-open-general")).toBeNull();

    // Escape steps back to the list first, then closes.
    await escape();
    expect(find("settings-open-general")).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await escape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("drops the address and user fields when the connections hold them", async () => {
    const onSignOut = vi.fn();
    await act(async () =>
      root.render(
        <Settings
          {...props({
            connections: {
              book: { active: "casa", connections: [conn("casa", "Casa")], palette: [] },
              onSwitch: vi.fn(),
              onNew: vi.fn(),
              onEdit: vi.fn(),
              onDisconnect: vi.fn(),
              onRemove: vi.fn(),
              onSignOut,
            },
          })}
        />,
      ),
    );
    expect(find("settings-open-account")?.textContent).toContain("Casa · ada@casa.example");
    await click("settings-open-account");
    expect(find("settings-server")).toBeNull();
    expect(find("settings-username")).toBeNull();
    expect(find("settings-save")).toBeNull();
    expect(find("connections-section")).not.toBeNull();
    expect(find("settings-signed-in")?.textContent).toContain("casa.example");
    await click("settings-sign-out");
    expect(onSignOut).toHaveBeenCalled();
  });

  it("keeps the account form where there are no saved connections", async () => {
    await resize(390);
    await act(async () => root.render(<Settings {...props({ initialSection: "account" })} />));
    expect((find("settings-server") as HTMLInputElement).value).toBe("https://casa.example");
    expect((find("settings-save") as HTMLButtonElement).disabled).toBe(true);
    await click("settings-back");
    expect(find("settings-server")).toBeNull();
  });

  it("opens About in place, with a way back to the list", async () => {
    await resize(390);
    await act(async () => root.render(<Settings {...props()} />));
    expect(find("settings-about")?.textContent).toContain(`Version ${__APP_VERSION__}`);
    await click("settings-about");
    expect(document.getElementById("settings-title")?.textContent).toBe("About");
    expect(find("about-version")).not.toBeNull();
    expect(find("settings-back")?.textContent).toBe("Settings");
    await click("settings-back");
    expect(find("about")).toBeNull();
    expect(find("settings-about")).not.toBeNull();
  });

  it("names a waiting update on the About row", async () => {
    const updater: Updater = {
      phase: { kind: "available", version: "9.9.9" },
      showCard: false,
      checkNow: vi.fn(),
      install: vi.fn(),
      restart: vi.fn(),
      later: vi.fn(),
      package: "appimage",
      confirm: null,
      proceed: vi.fn(async () => undefined),
      cancelConfirm: vi.fn(),
    };
    await act(async () => root.render(<Settings {...props({ updater })} />));
    expect(find("settings-about")?.textContent).toContain("9.9.9 available");
    expect(find("settings-about")?.querySelector(".unread-dot")).not.toBeNull();
  });

  it("lists the shortcuts from General, and goes back to General", async () => {
    await act(async () => root.render(<Settings {...props({ initialSection: "general" })} />));
    await click("settings-open-shortcuts");
    expect(document.getElementById("settings-title")?.textContent).toBe("Keyboard shortcuts");
    expect(find("settings-shortcuts")?.textContent).toContain("New conversation with the open bot");
    expect(find("settings-back")?.textContent).toBe("General");
    await escape();
    expect(document.getElementById("settings-title")?.textContent).toBe("General");
  });

  it("opens the pages left to the Hermes Agent in the browser", async () => {
    await resize(390);
    await act(async () => root.render(<Settings {...props()} />));
    expect(find("settings-open-agent")?.textContent).toContain("Open in Hermes");
    await click("settings-open-agent");
    expect(document.getElementById("settings-title")?.textContent).toBe("Hermes Agent");
    expect(find("settings-agent")?.querySelectorAll(".settings-nav-row")).toHaveLength(7);
    await click("settings-agent-safety");
    expect(openExternal).toHaveBeenCalledWith(
      "https://casa.example/#/settings?tab=config%3Asafety",
    );
    await click("settings-back");
    expect(find("settings-open-agent")).not.toBeNull();
  });

  it("omits unavailable entries and empty groups with no server or open bot", async () => {
    await act(async () => root.render(<Settings {...props({ serverUrl: "" })} />));
    expect(find("settings-open-agent")).toBeNull();
    expect(find("settings-access")).toBeNull();
    expect([...host.querySelectorAll("nav h3")].map((heading) => heading.textContent)).toEqual([
      "App preferences",
      "Account and services",
    ]);
  });
});
