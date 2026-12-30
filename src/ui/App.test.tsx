/**
 * @vitest-environment happy-dom
 * @vitest-environment-options {"url": "http://127.0.0.1:18743/"}
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startMock } from "../../mock/gateway.mjs";
import { HermesClient } from "../protocol/client";
import { App } from "./App";
import { installOverlayEscape, resetOverlayState } from "./overlays";

// The page origin above and the mock port must match: the demo button signs in
// to window.location.origin, as it does in the browser preview.
const PORT = 18743;
const ORIGIN = `http://127.0.0.1:${PORT}`;

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let host: HTMLDivElement;

function find(testId: string): HTMLElement | null {
  return host.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

function get(testId: string): HTMLElement {
  const node = find(testId);
  if (!node) throw new Error(`missing [data-testid="${testId}"]`);
  return node;
}

function page(testId: string): HTMLElement {
  const node = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (!node) throw new Error(`missing [data-testid="${testId}"]`);
  return node;
}

function byLabel(label: string): HTMLElement {
  const node = host.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (!node) throw new Error(`missing [aria-label="${label}"]`);
  return node;
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 4000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
  }
}

async function click(node: HTMLElement) {
  await act(async () => {
    node.click();
  });
}

/** Set a controlled field the way a keystroke does, so React sees the change. */
async function type(node: HTMLElement, value: string) {
  const proto =
    node instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : node instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  await act(async () => {
    setter?.call(node, value);
    node.dispatchEvent(
      new Event(node instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }),
    );
  });
}

async function submit(form: HTMLElement) {
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

async function press(key: string, init: KeyboardEventInit = {}) {
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}

const text = () => host.textContent ?? "";

describe("App against the mock gateway", () => {
  let mock: Awaited<ReturnType<typeof startMock>>;
  let root: Root;

  beforeEach(async () => {
    localStorage.clear();
    mock = await startMock({ port: PORT });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(<App />));
    await waitFor(() => find("onboarding-server") !== null, "the sign-in form");
  });

  afterEach(async () => {
    // Sign out first so the reconnect loop stops before the gateway goes away.
    const account = find("account-menu");
    if (account) {
      await click(account);
      await click(get("logout"));
      const confirm = find("confirm-logout");
      if (confirm) await submit(confirm);
      await waitFor(() => find("onboarding-server") !== null, "sign-out");
    }
    await act(async () => root.unmount());
    host.remove();
    document.body.innerHTML = "";
    await mock.close();
  });

  async function demoSignIn() {
    await click(get("demo-login"));
    await waitFor(() => find("bot-default") !== null, "the bot list");
    await waitFor(
      () => find("message-list")?.textContent?.includes("Hi, what can you do?") ?? false,
      "the default transcript",
    );
  }

  it("shows the sign-in form with the demo shortcut in the browser", () => {
    expect(text()).toContain("Sign in to Hermes");
    expect(find("demo-login")).not.toBeNull();
    expect(find("sidebar")).toBeNull();
  });

  it("shows XMuse gateway guidance and guards the local Mac shortcut", async () => {
    const server = get("onboarding-server") as HTMLInputElement;
    const password = host.querySelector<HTMLInputElement>("input[type=password]");
    const hint = get("xmuse-gateway-hint");
    const local = get("xmuse-local-gateway") as HTMLButtonElement;
    expect(server.getAttribute("aria-describedby")).toBe(hint.id);
    expect(server.getAttribute("spellcheck")).toBe("false");
    expect(hint.textContent).toContain("XMuse");
    expect(hint.textContent).toContain("http://127.0.0.1:9120");
    expect(hint.textContent).toContain("HTTPS");
    expect(hint.textContent).toContain("8642");
    expect(local.type).toBe("button");
    expect(local.disabled).toBe(false);
    await click(local);
    expect(server.value).toBe("http://127.0.0.1:9120");
    expect(find("sidebar")).toBeNull();
    expect(local.disabled).toBe(true);
    await type(server, "");
    expect(local.disabled).toBe(false);
    await type(password!, "secret");
    expect(local.disabled).toBe(true);
    await click(get("cloud-mode"));
    expect(find("xmuse-gateway-hint")).toBeNull();
    expect(find("xmuse-local-gateway")).toBeNull();
  });

  it("hides the local Mac shortcut on Android", async () => {
    document.documentElement.classList.add("android");
    try {
      await click(get("cloud-mode"));
      await click(get("gateway-mode"));
      const server = get("onboarding-server");
      const hint = get("xmuse-gateway-hint");
      expect(server.getAttribute("aria-describedby")).toBe(hint.id);
      expect(hint.textContent).toContain("XMuse");
      expect(hint.textContent).toContain("HTTPS");
      expect(hint.textContent).toContain("8642");
      expect(hint.textContent).not.toContain("127.0.0.1");
      expect(hint.textContent).not.toContain("Mac");
      expect(find("xmuse-local-gateway")).toBeNull();
    } finally {
      document.documentElement.classList.remove("android");
    }
  });

  it("switches the sign-in form to Portuguese", async () => {
    const select = host.querySelector<HTMLSelectElement>("details.advanced select");
    if (!select) throw new Error("missing language select");
    await type(select, "pt-BR");
    expect(text()).toContain("Entrar no Hermes");
    expect(document.documentElement.lang).toBe("pt-BR");
  });

  it("switches the sign-in form to Simplified Chinese", async () => {
    const select = host.querySelector<HTMLSelectElement>("details.advanced select");
    if (!select) throw new Error("missing language select");
    await type(select, "zh-CN");
    expect(text()).toContain("登录 Hermes");
    expect(document.documentElement.lang).toBe("zh-CN");
  });

  it("offers Hermes Cloud on the sign-in card and keeps that path in the installed app", async () => {
    await click(get("cloud-mode"));
    expect(find("onboarding-server")).toBeNull();
    expect(find("demo-login")).toBeNull();
    const dashboard = get("onboarding-dashboard") as HTMLInputElement;
    await type(dashboard, "http://hermes.example.com");
    expect(find("insecure-server")?.textContent).toContain("unencrypted");
    await type(dashboard, "https://hermes.example.com");
    expect(find("insecure-server")).toBeNull();
    await submit(host.querySelector("main.onboarding form")!);
    await waitFor(() => host.querySelector("main.onboarding .banner") !== null, "the banner");
    expect(text()).toContain("installed app");
    expect(find("sidebar")).toBeNull();
    await click(get("gateway-mode"));
    expect(find("onboarding-server")).not.toBeNull();
    expect(find("demo-login")).not.toBeNull();
  });

  it("warns about a plain http gateway on another machine", async () => {
    const server = get("onboarding-server") as HTMLInputElement;
    await type(server, "http://hermes.example.com");
    expect(find("insecure-server")?.textContent).toContain("unencrypted");
    await type(server, "https://hermes.example.com");
    expect(find("insecure-server")).toBeNull();
    await type(server, ORIGIN);
    expect(find("insecure-server")).toBeNull();
  });

  it("keeps the form and shows a banner on a wrong password", async () => {
    const [server, user, password] = Array.from(
      host.querySelectorAll<HTMLInputElement>("main.onboarding input:not([type=checkbox])"),
    );
    await type(server!, ORIGIN);
    await type(user!, "demo");
    await type(password!, "nope");
    await submit(host.querySelector("main.onboarding form")!);
    await waitFor(() => host.querySelector("main.onboarding .banner") !== null, "the banner");
    expect(find("sidebar")).toBeNull();
    expect(find("onboarding-server")).not.toBeNull();
  });

  it("signs in with the form and opens the default bot", async () => {
    const [server, user, password] = Array.from(
      host.querySelectorAll<HTMLInputElement>("main.onboarding input:not([type=checkbox])"),
    );
    await type(server!, ORIGIN);
    await type(user!, "demo");
    await type(password!, "demo");
    await submit(host.querySelector("main.onboarding form")!);
    await waitFor(() => find("bot-default") !== null, "the bot list");
    expect(get("bot-default").className).toContain("selected");
    expect(get("connection").textContent).toContain("Connected");
    expect(host.querySelector(".topbar .titles strong")?.textContent).toBe("Hermes");
    expect(get("sidebar").classList.contains("open")).toBe(false);
  });

  it("opens the desktop drawer over the chat and Escape closes it", async () => {
    await demoSignIn();
    await click(get("menu"));
    expect(get("sidebar").classList.contains("open")).toBe(true);
    await press("Escape");
    expect(get("sidebar").classList.contains("open")).toBe(false);
  });

  it("moves the selection when another bot is picked", async () => {
    await demoSignIn();
    await click(get("bot-pesquisa"));
    await waitFor(
      () => host.querySelector(".topbar .titles strong")?.textContent === "Pesquisa",
      "the Pesquisa title",
    );
    expect(get("bot-pesquisa").className).toContain("selected");
    expect(get("bot-default").className).not.toContain("selected");
  });

  it("sends from the composer and shows the reply", async () => {
    await demoSignIn();
    const composer = get("composer") as HTMLTextAreaElement;
    await waitFor(() => !composer.disabled, "the composer to enable");
    await type(composer, "summarize the notes");
    await submit(composer.form!);
    await waitFor(
      () => get("message-list").textContent?.includes("Got it: summarize the notes") ?? false,
      "the reply",
    );
    expect(get("message-list").textContent).toContain("summarize the notes");
    expect((get("composer") as HTMLTextAreaElement).value).toBe("");
  });

  it("opens, switches and closes the side panel, and remembers it", async () => {
    await demoSignIn();
    expect(find("side-panel")).toBeNull();
    const history = get("history-sheet");
    expect(get("sidebar").contains(history)).toBe(true);
    expect(
      get("bot-default").compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const toggle = get("panel-toggle");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");

    await click(toggle);
    expect(find("side-panel")).not.toBeNull();
    expect(get("panel-toggle").getAttribute("aria-pressed")).toBe("true");
    expect(get("panel-tab-activity").getAttribute("aria-selected")).toBe("true");
    expect(host.querySelectorAll("[data-testid=history-sheet]")).toHaveLength(1);
    expect(get("side-panel").contains(history)).toBe(false);
    expect(find("tasks-panel")).not.toBeNull();
    expect(localStorage.getItem("hermes.sidePanel.open")).toBe("1");

    await click(get("panel-tab-library"));
    expect(get("panel-tab-library").getAttribute("aria-selected")).toBe("true");
    expect(localStorage.getItem("hermes.sidePanel.tab")).toBe("library");

    await click(get("panel-close"));
    expect(find("side-panel")).toBeNull();
    expect(get("history-sheet")).toBe(history);
    expect(localStorage.getItem("hermes.sidePanel.open")).toBe("0");
  });

  it("closes the side panel with Escape", async () => {
    await demoSignIn();
    await click(get("panel-toggle"));
    expect(find("side-panel")).not.toBeNull();
    await press("Escape");
    expect(find("side-panel")).toBeNull();
  });

  it("opens the bot settings from the panel and goes back with Back", async () => {
    await demoSignIn();
    await click(get("panel-toggle"));
    await click(get("panel-settings"));
    await waitFor(() => find("edit-bot-form") !== null, "the bot settings");
    expect(find("panel-tab-activity")).toBeNull();
    // Back and the footer are the ways out; the Edit bot button hides.
    expect(find("panel-settings")).toBeNull();

    await click(get("panel-back"));
    expect(find("edit-bot-form")).toBeNull();
    expect(find("panel-tab-activity")).not.toBeNull();
  });

  it("names the bot in one compact row with a labeled edit button", async () => {
    await demoSignIn();
    await click(get("panel-toggle"));
    const identity = get("panel-identity");
    expect(identity.textContent).toBe("Hermes");
    expect(identity.children.length).toBe(2);
    expect(get("panel-settings").textContent).toBe("Edit bot");
    // The panel body opens on the tabs, not on a second large avatar.
    expect(get("side-panel").querySelector(".side-body")?.previousElementSibling?.className).toBe(
      "segmented",
    );
  });

  it("keeps the active quote and unsent draft across a reconnect", async () => {
    await demoSignIn();
    await click(get("reply"));
    await waitFor(() => find("quote-bar") !== null, "the quote bar");
    await type(get("composer") as HTMLTextAreaElement, "keep draft");
    const start = mock.state.calls.length;
    try {
      await act(async () => {
        await fetch(`${ORIGIN}/mock/hold`, { method: "POST" });
        await fetch(`${ORIGIN}/mock/drop`, { method: "POST" });
      });
      await waitFor(
        () =>
          mock.state.calls.slice(start).some((c) => c.method === "session.events.since") &&
          (get("composer") as HTMLTextAreaElement).disabled,
        "the held replay",
        8000,
      );
    } finally {
      await act(async () => {
        await fetch(`${ORIGIN}/mock/release`, { method: "POST" });
      });
    }
    await waitFor(
      () => {
        const el = find("composer") as HTMLTextAreaElement | null;
        return (
          mock.state.calls.slice(start).some((c) => c.method === "groups.capabilities") &&
          el !== null &&
          !el.disabled
        );
      },
      "the reconnect",
      8000,
    );
    expect(find("quote-bar")).not.toBeNull();
    expect((get("composer") as HTMLTextAreaElement).value).toBe("keep draft");
  });

  async function openNotebookFiles() {
    await waitFor(() => find("history-list") !== null, "the conversation list");
    await waitFor(
      () => find("session-s-files")?.querySelector("button") != null,
      "the notebook conversation row",
    );
    await click(get("session-s-files").querySelector("button")!);
    await waitFor(() => find("history-back") !== null, "the stored conversation");
  }

  it.each([
    {
      label: "signing out and back into default",
      leave: async () => {
        await click(get("account-menu"));
        await click(get("logout"));
        const confirm = find("confirm-logout");
        if (confirm) await submit(confirm);
        await waitFor(() => find("onboarding-server") !== null, "sign-out");
        await demoSignIn();
      },
    },
    {
      label: "switching to a stored conversation",
      leave: openNotebookFiles,
    },
  ])("clears the active quote after $label", async ({ leave }) => {
    await demoSignIn();
    await click(get("reply"));
    await waitFor(() => find("quote-bar") !== null, "the quote bar");
    await leave();
    expect(find("quote-bar")).toBeNull();
    await waitFor(() => {
      const el = find("composer") as HTMLTextAreaElement | null;
      return el !== null && !el.disabled;
    }, "the composer to enable");
    const composer = get("composer") as HTMLTextAreaElement;
    await type(composer, "fresh message");
    await submit(composer.form!);
    await waitFor(
      () => mock.state.calls.some((c) => c.method === "prompt.submit"),
      "the prompt submit",
    );
    expect(mock.state.calls.find((c) => c.method === "prompt.submit")?.params.text).toBe(
      "fresh message",
    );
    await waitFor(
      () => (find("composer") as HTMLTextAreaElement | null)?.value === "",
      "the draft to clear",
    );
  });

  async function attachUrl(url: string) {
    await click(get("attach-open"));
    await click(page("attach-url"));
    const input = page("attach-url-input") as HTMLInputElement;
    await type(input, url);
    await submit(input.form!);
    expect(get("attach-chips").textContent).toContain(url);
  }

  it("titles the header with the conversation opened from the sidebar", async () => {
    await demoSignIn();
    expect(host.querySelector(".topbar .titles span")?.textContent).toBe("Continuous chat");
    await waitFor(() => find("session-s-files") !== null, "the notebook row");
    const original = HermesClient.prototype.request;
    const request = vi
      .spyOn(HermesClient.prototype, "request")
      .mockImplementationOnce(async function (this: HermesClient, ...args) {
        const snapshot = await original.apply(this, args);
        return { ...(snapshot as object), session_id: "live-files", stored_session_id: "s-files" };
      });
    try {
      await openNotebookFiles();
      expect(request).toHaveBeenCalledWith("session.resume", {
        profile: "default",
        session_id: "s-files",
      });
      await waitFor(
        () => find("message-list")?.textContent?.includes("fictional notebook notes") ?? false,
        "the notebook transcript",
      );
      expect(get("session-s-files").querySelector(".selected")).not.toBeNull();
    } finally {
      request.mockRestore();
    }
    expect(host.querySelector(".topbar .titles span")?.textContent).toBe("Notebook files");

    await click(get("history-back"));
    await waitFor(() => find("history-back") === null, "the bot chat");
    expect(host.querySelector(".topbar .titles span")?.textContent).toBe("Continuous chat");
  });

  it.each(["create", "resume"])(
    "keeps the drawer on %s failure and enters the new conversation on retry",
    async (step) => {
      await demoSignIn();
      await click(get("menu"));
      await waitFor(() => find("session-s-files") !== null, "the conversation list");
      const request = vi.spyOn(HermesClient.prototype, "request");
      if (step === "resume") request.mockResolvedValueOnce({ stored_session_id: "new-record" });
      request.mockRejectedValueOnce(new Error("Create failed"));
      try {
        await click(get("history-new"));
        expect(request).toHaveBeenCalledWith(
          "session.create",
          expect.objectContaining({ profile: "default" }),
        );
        if (step === "resume") {
          expect(request).toHaveBeenCalledWith("session.resume", {
            profile: "default",
            session_id: "new-record",
          });
        }
        expect(get("history-new-error").textContent).toContain("Create failed");
        expect(get("sidebar").classList.contains("open")).toBe(true);
      } finally {
        request.mockRestore();
      }
      await click(get("history-new"));
      await waitFor(
        () => find("history-back") !== null && !get("sidebar").classList.contains("open"),
        "the new conversation",
      );
      expect(find("history-new-error")).toBeNull();
      expect(get("sidebar").classList.contains("open")).toBe(false);
      expect(host.querySelector(".topbar .titles span")?.textContent).toBe("New conversation");
      await waitFor(
        () => get("history-list").querySelector(".selected")?.textContent === "New conversation",
        "the selected new row",
      );
    },
  );

  it.each(["switch", "reselect", "reopen"])(
    "does not close a newer drawer on late creation after %s",
    async (navigation) => {
      await demoSignIn();
      await openNotebookFiles();
      await waitFor(() => !(get("composer") as HTMLTextAreaElement).disabled, "the stored chat");
      await click(get("menu"));
      let finish!: () => void;
      const request = vi.spyOn(HermesClient.prototype, "request").mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ session_id: "late" });
          }),
      );
      try {
        await click(get("history-new"));
        expect(request).toHaveBeenCalledWith(
          "session.create",
          expect.objectContaining({ profile: "default" }),
        );
        if (navigation === "switch") {
          await click(get("bot-pesquisa"));
          await waitFor(() => find("session-s-viagem") !== null, "the other bot's history");
          expect(find("session-s-files")).toBeNull();
          await click(get("menu"));
        }
        if (navigation === "reopen") {
          await click(host.querySelector<HTMLButtonElement>(".shell > .scrim")!);
          expect(get("sidebar").classList.contains("open")).toBe(false);
        } else {
          await click(get("bot-default"));
          await waitFor(
            () => find("session-s-bot-default")?.querySelector(".selected") != null,
            "the original bot's history",
          );
        }
        await click(get("menu"));
        request.mockClear();
        await act(async () => finish());
        expect(get("sidebar").classList.contains("open")).toBe(true);
        if (navigation === "reopen") {
          expect(host.querySelector(".topbar .titles span")?.textContent).toBe("New conversation");
          return;
        }
        expect(find("history-back")).toBeNull();
        expect(request).not.toHaveBeenCalledWith(
          "session.list",
          expect.objectContaining({ scope: "stored" }),
        );
      } finally {
        request.mockRestore();
      }
    },
  );

  it.each([false, true])("late submit clears only sent draft (edit=%s)", async (edit) => {
    await demoSignIn();
    const composer = () => get("composer") as HTMLTextAreaElement;
    await waitFor(() => !composer().disabled, "the composer to enable");
    const [draft, urlA, urlB] = ["draft alpha", "https://example.test/a", "https://example.test/b"];
    await type(composer(), draft);
    await attachUrl(urlA);
    const orig = HermesClient.prototype.submitPrompt;
    let acked = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const spy = vi
      .spyOn(HermesClient.prototype, "submitPrompt")
      .mockImplementationOnce(async function (this: HermesClient, params) {
        const res = await orig.call(this, params);
        acked = true;
        await gate;
        return res;
      });
    try {
      await submit(composer().form!);
      await waitFor(() => acked, "prompt.submit ack");
      await click(get("panel-toggle"));
      await openNotebookFiles();
      await click(get("panel-close"));
      expect(find("side-panel")).toBeNull();
      await waitFor(
        () => !composer().disabled && !(get("attach-open") as HTMLButtonElement).disabled,
        "the resumed composer to enable",
      );
      if (edit) {
        await type(composer(), `${draft}!`);
        await type(composer(), draft);
        await attachUrl(urlB);
      }
      await act(async () => {
        release();
        await gate;
      });
      await waitFor(() => !(find("attach-chips")?.textContent ?? "").includes(urlA), "clear urlA");
      const chips = find("attach-chips")?.textContent ?? "";
      expect(chips).not.toContain(urlA);
      expect(composer().value).toBe(edit ? draft : "");
      if (edit) expect(chips).toContain(urlB);
      else expect(find("attach-chips")).toBeNull();
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it("keeps a scheduled task to its switch and run, with the rest in a menu", async () => {
    await demoSignIn();
    await click(get("panel-toggle"));
    await waitFor(() => find("job-job-briefing") !== null, "the scheduled task");
    expect(find("cron-run-job-briefing")).not.toBeNull();
    expect(find("cron-job-briefing")?.getAttribute("role")).toBe("switch");
    expect(find("cron-edit-job-briefing")).toBeNull();

    await click(get("cron-more-job-briefing"));
    expect(find("cron-edit-job-briefing")).not.toBeNull();
    expect(find("cron-history-job-briefing")).not.toBeNull();
    expect(find("cron-open-job-briefing")).not.toBeNull();
  });

  it("keeps Duplicate out of the danger zone", async () => {
    await demoSignIn();
    await click(get("panel-toggle"));
    await click(get("panel-settings"));
    await waitFor(() => find("edit-bot-form") !== null, "the bot settings");
    expect(get("copy-zone").contains(get("duplicate-bot"))).toBe(true);
    expect(get("danger-zone").contains(get("duplicate-bot"))).toBe(false);
  });

  it("explains the library before the search, with one search label", async () => {
    await demoSignIn();
    await click(get("panel-toggle"));
    await click(get("panel-tab-library"));
    const pane = get("files-sheet");
    expect(pane.firstElementChild?.className).toBe("note");
    const search = get("library-search") as HTMLInputElement;
    expect(search.getAttribute("aria-label")).toBe("Search files");
    expect(pane.textContent).not.toContain("Search files");
  });

  it("opens a library file in the preview and leaves the panel open", async () => {
    installOverlayEscape();
    await demoSignIn();
    await click(get("panel-toggle"));
    await click(get("panel-tab-library"));
    const search = get("library-search") as HTMLInputElement;
    await type(search, "index");
    const libraryCard = get("side-panel").querySelector("[data-testid=file-card]")!;
    await click(libraryCard.querySelector("[data-testid=file-preview]")!);
    await waitFor(() => find("document-panel") !== null, "the document preview");
    expect(find("side-panel")).not.toBeNull();
    expect(get("panel-tab-library").getAttribute("aria-selected")).toBe("true");
    expect(search.value).toBe("index");

    await press("Escape");
    await waitFor(() => find("document-panel") === null, "the preview to close");
    expect(find("side-panel")).not.toBeNull();
    expect((get("library-search") as HTMLInputElement).value).toBe("index");

    await click(get("side-panel").querySelector("button.file-face")!);
    await waitFor(() => find("document-panel") !== null, "the preview from the row");
    expect(find("side-panel")).not.toBeNull();
    await click(get("document-close"));
    expect(find("document-panel")).toBeNull();
    expect(find("side-panel")).not.toBeNull();
  });

  it("creates a bot from the sidebar dialog", async () => {
    await demoSignIn();
    await click(get("new-bot"));
    await type(get("new-bot-name"), "notas");
    await type(get("new-bot-description"), "Keeps notes");
    await submit(get("new-bot-form"));
    await waitFor(() => find("bot-notas") !== null, "the new bot");
    expect(find("new-bot-form")).toBeNull();
    expect(get("bot-notas").className).toContain("selected");
  });

  it("deletes a bot from its sidebar menu, opened with a right click", async () => {
    await demoSignIn();
    await waitFor(() => find("bot-pesquisa") !== null, "the second bot");
    const row = get("bot-pesquisa").parentElement!;
    await act(async () => {
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    const remove = get("bot-delete-pesquisa");
    expect(remove.className).toBe("danger");
    expect(remove.previousElementSibling?.className).toBe("menu-sep");
    await click(remove);
    const dialog = get("confirm-delete-bot-sidebar");
    const confirm = dialog.querySelector<HTMLButtonElement>("button.danger")!;
    expect(confirm.disabled).toBe(true);
    await type(get("delete-confirm-name-sidebar"), "pesquisa");
    expect(confirm.disabled).toBe(false);
    await submit(dialog);
    await waitFor(() => find("bot-pesquisa") === null, "the bot to go away");
    expect(find("confirm-delete-bot-sidebar")).toBeNull();
  });

  it("offers no delete for the default bot", async () => {
    await demoSignIn();
    await click(get("edit-bot-default"));
    expect(find("bot-history-default")).toBeNull();
    expect(find("edit-bot-action-default")).not.toBeNull();
    expect(find("bot-delete-default")).toBeNull();
  });

  async function openRooms() {
    await click(get("account-menu"));
    await waitFor(() => find("account-rooms") !== null, "the rooms entry");
    await click(get("account-rooms"));
    await waitFor(() => find("room-room-planejamento") !== null, "the room list");
  }

  async function enterPlanning() {
    await openRooms();
    await click(get("room-room-planejamento"));
    await waitFor(() => find("room-log")?.querySelector(".bubble-who") != null, "the room reply");
    const reply = get("room-log").querySelector(".assistant-wrap")!;
    expect(reply.querySelector(".bubble-who")?.textContent).toContain("Hermes");
    expect(reply.querySelector(".bubble.assistant")?.textContent).toContain(
      "I can start with the scope.",
    );
  }

  it("keeps rooms in the account menu and opens a room without a history card", async () => {
    await demoSignIn();
    expect(find("room-room-planejamento")).toBeNull();
    expect(find("new-room")).toBeNull();
    await openRooms();
    expect(get("room-room-planejamento").closest(".sidebar")).toBeNull();
    await click(get("rooms-close"));
    expect(find("room-room-planejamento")).toBeNull();
    expect(find("history-sheet")).not.toBeNull();
    await openRooms();
    await click(get("room-more-room-planejamento"));
    await click(get("room-disband-room-planejamento"));
    const confirm = get("confirm-disband-sidebar");
    expect(host.querySelectorAll(".modal")).toHaveLength(1);
    await click(confirm.querySelector<HTMLButtonElement>("button.quiet")!);
    expect(mock.state.calls.some((c) => c.method === "groups.disband")).toBe(false);
    await enterPlanning();
    expect(host.querySelector(".modal")).toBeNull();
    expect(find("history-sheet")).toBeNull();
    expect(host.querySelector(".topbar .titles strong")?.textContent).toBe("Planning");
    expect(host.querySelector(".topbar .titles span")?.textContent).toContain("Pesquisa");
    await click(get("bot-default"));
    await waitFor(() => find("session-s-files") !== null, "the bot's conversations");
  });

  it("creates and enters a room from the account menu without stacked dialogs", async () => {
    await demoSignIn();
    await openRooms();
    await click(get("new-room"));
    const form = get("new-room-form");
    expect(host.querySelectorAll(".modal")).toHaveLength(1);
    await type(form.querySelector("input")!, "Ideas");
    for (const member of form.querySelectorAll<HTMLInputElement>("input[type=checkbox]")) {
      await click(member);
    }
    await submit(form);
    await waitFor(() => find("room-log") !== null && !find("new-room-form"), "the new room");
    expect(get("room-log").textContent).toContain("This room has no messages yet.");
    expect(host.querySelector(".topbar .titles strong")?.textContent).toBe("Ideas");
  });

  async function openRoomSettings(extraBot = "") {
    await demoSignIn();
    if (extraBot) {
      await click(get("new-bot"));
      await type(get("new-bot-name"), extraBot);
      await submit(get("new-bot-form"));
      await waitFor(() => find(`bot-${extraBot}`) !== null, "the new bot");
    }
    await enterPlanning();
    await click(get("panel-toggle"));
    await click(get("panel-settings"));
    await waitFor(() => find("room-menu") !== null, "the room settings");
  }

  async function hostCalls(method: string): Promise<Array<{ params: Record<string, unknown> }>> {
    const calls = (await fetch(`${ORIGIN}/mock/calls`).then((response) =>
      response.json(),
    )) as Array<{
      method: string;
      params: Record<string, unknown>;
    }>;
    return calls.filter((call) => call.method === method);
  }

  it("adds and removes bots of an existing room", async () => {
    await openRoomSettings("notas");
    await click(get("room-members"));
    await waitFor(() => find("room-members-form") !== null, "the room bots form");
    // Leaving one bot is refused before the gateway is asked.
    await click(get("room-member-pesquisa"));
    await submit(get("room-members-form"));
    expect(get("room-members-form").textContent).toContain("2 to 6");
    await click(get("room-member-pesquisa"));
    await click(get("room-add-notas"));
    await submit(get("room-members-form"));
    await waitFor(() => find("room-members-form") === null, "the saved roster");
    const [update] = await hostCalls("groups.members.update");
    expect(update.params.expected_revision).toBe(1);
    expect((update.params.members as Array<{ profile: string }>).map((m) => m.profile)).toEqual([
      "default",
      "pesquisa",
      "notas",
    ]);
  });

  it("chooses the room's lead without blanking its purpose", async () => {
    await openRoomSettings();
    await click(get("room-context"));
    await waitFor(() => find("room-routing") !== null, "the routing choice");
    await type(get("room-purpose"), "Plan the trip");
    await click(get("room-routing-lead"));
    await type(get("room-lead"), "pesquisa");
    await submit(get("room-context-form"));
    await waitFor(() => find("room-context-form") === null, "the saved context");
    const [saved] = await hostCalls("groups.context");
    expect(saved.params).toMatchObject({
      purpose: "Plan the trip",
      routing: "lead",
      lead_member_id: "pesquisa",
    });
    expect(typeof saved.params.event_id).toBe("string");

    // Reopening reads it back from the gateway.
    await click(get("room-context"));
    await waitFor(() => find("room-lead") !== null, "the saved lead");
    expect((get("room-lead") as HTMLSelectElement).value).toBe("pesquisa");
    expect((get("room-purpose") as HTMLInputElement).value).toBe("Plan the trip");
  });

  it("invites a bot from another gateway of the host", async () => {
    await openRoomSettings();
    await click(get("room-invite"));
    await waitFor(() => find("room-invite-bot") !== null, "the other gateway's bots");
    await submit(get("room-invite-form"));
    await waitFor(() => find("room-invite-form") === null, "the invited bot");
    const [seat] = await hostCalls("groups.members.update");
    const members = seat.params.members as Array<{ target?: { kind?: string } }>;
    expect(members.at(-1)?.target?.kind).toBe("peer");
    const [bind] = await hostCalls("groups.peer.register");
    expect(bind.params).toMatchObject({ room_id: "room-planejamento", target_profile: "default" });
  });

  it("opens and closes the account settings", async () => {
    await demoSignIn();
    await click(byLabel("Settings"));
    await waitFor(() => find("settings") !== null, "the settings dialog");
    expect(find("settings-general")).not.toBeNull();
    expect(find("settings-server")).toBeNull();
    expect(get("settings-open-account").textContent).toContain("demo@");
    await click(get("settings-open-account"));
    expect((get("settings-server") as HTMLInputElement).value).toBe(ORIGIN);
    expect((get("settings-username") as HTMLInputElement).value).toBe("demo");
    await click(get("settings-open-general"));
    expect(find("settings-server")).toBeNull();
    expect(find("settings-general")).not.toBeNull();
    await click(get("settings-close"));
    expect(find("settings")).toBeNull();
  });

  it("saves a provider key before the model list, then the chosen model", async () => {
    await demoSignIn();
    await click(byLabel("Settings"));
    await click(get("settings-open-gateway"));
    await waitFor(() => {
      const select = find("provider-select");
      return (
        select instanceof HTMLSelectElement &&
        Array.from(select.options).some((option) => option.value === "openai-api")
      );
    }, "the provider list");
    // The Gateway section has only the provider's own Save, no account form.
    expect(find("settings-save")).toBeNull();
    await type(get("provider-select"), "openai-api");
    await waitFor(() => find("provider-model") instanceof HTMLInputElement, "the model name field");
    expect((get("provider-save") as HTMLButtonElement).disabled).toBe(true);
    await type(get("provider-key"), "fixture-key");
    expect((get("provider-save") as HTMLButtonElement).disabled).toBe(false);
    await click(get("provider-save"));
    await waitFor(
      () => find("provider-model") instanceof HTMLSelectElement,
      "the model list after the key",
    );
    const model = get("provider-model") as HTMLSelectElement;
    expect(Array.from(model.options).map((option) => option.value)).toEqual([
      "example-small",
      "example-large",
    ]);
    expect(model.value).toBe("example-small");
    expect((get("provider-key") as HTMLInputElement).value).toBe("");
    expect(find("settings-password")).toBeNull();
    expect(text()).not.toContain("fixture-key");
    expect(JSON.stringify(localStorage)).not.toContain("fixture-key");
    expect(get("provider-key-status").textContent).toContain("A key is saved on the gateway.");
    expect(text()).not.toContain("This provider signs in on the gateway.");

    const savedKey = await fetch(`${ORIGIN}/mock/provider`, { credentials: "include" }).then(
      (response) => response.json(),
    );
    expect(savedKey).toMatchObject({
      provider: "mock",
      model: "mock-model",
      keys: { OPENAI_API_KEY: true },
    });

    await click(get("provider-save"));
    const modelStarted = Date.now();
    let stored = await fetch(`${ORIGIN}/mock/provider`, { credentials: "include" }).then(
      (response) => response.json(),
    );
    while (stored.model !== "example-small") {
      if (Date.now() - modelStarted > 4000) throw new Error("timed out waiting for the main model");
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
      stored = await fetch(`${ORIGIN}/mock/provider`, { credentials: "include" }).then((response) =>
        response.json(),
      );
    }
    const env = await fetch(`${ORIGIN}/api/env`, { credentials: "include" }).then((response) =>
      response.json(),
    );
    expect(env.OPENAI_API_KEY.is_set).toBe(true);
    expect(JSON.stringify(env)).not.toContain("fixture-key");
    expect(stored).toMatchObject({
      provider: "openai-api",
      model: "example-small",
      keys: { OPENAI_API_KEY: true },
    });
    expect(JSON.stringify(stored)).not.toContain("fixture-key");
    await waitFor(() => {
      const close = find("settings-close");
      return close instanceof HTMLButtonElement && !close.disabled;
    }, "the settings dialog to unlock");

    await click(get("settings-close"));
    expect(find("settings")).toBeNull();
    installOverlayEscape();
    await click(get("model-open"));
    await waitFor(
      () => document.querySelector("[data-testid='model-pin-mock-model']") !== null,
      "the session model in the menu",
    );
    await press("Escape");
    expect(document.querySelector("[data-testid='model-menu']")).toBeNull();
    resetOverlayState();
  });

  it("reloads the model list when the key is stored and the model save fails", async () => {
    await demoSignIn();
    await click(byLabel("Settings"));
    await click(get("settings-open-gateway"));
    await waitFor(() => {
      const select = find("provider-select");
      return (
        select instanceof HTMLSelectElement &&
        Array.from(select.options).some((option) => option.value === "example-listed")
      );
    }, "the provider list");
    await type(get("provider-select"), "example-listed");
    await waitFor(() => find("provider-model") instanceof HTMLSelectElement, "the listed models");
    expect(get("provider-key-status").textContent).toContain("No key saved yet.");
    await type(get("provider-model"), "example-broken");
    await type(get("provider-key"), "fixture-key");
    await click(get("provider-save"));
    await waitFor(
      () => (find("provider-error")?.textContent ?? "").includes("cannot be selected"),
      "the model error",
    );
    expect(find("provider-model")).toBeInstanceOf(HTMLSelectElement);
    expect(
      Array.from((get("provider-model") as HTMLSelectElement).options).map(
        (option) => option.value,
      ),
    ).toEqual(["example-small", "example-broken"]);
    expect(get("provider-key-status").textContent).toContain("A key is saved on the gateway.");
    expect(text()).not.toContain("This provider signs in on the gateway.");
    expect(text()).not.toContain("fixture-key");
    const stored = await fetch(`${ORIGIN}/mock/provider`, { credentials: "include" }).then(
      (response) => response.json(),
    );
    expect(stored).toMatchObject({
      provider: "mock",
      model: "mock-model",
      keys: { EXAMPLE_LISTED_API_KEY: true },
    });
    expect(JSON.stringify(stored)).not.toContain("fixture-key");
  });

  it("replaces a saved provider key from the field and can remove it", async () => {
    const nextKey = "fixture-key-next";
    async function envLog(): Promise<Array<{ op: string; key: string; value?: string }>> {
      return fetch(`${ORIGIN}/mock/env-log`, { credentials: "include" }).then((response) =>
        response.json(),
      );
    }

    await demoSignIn();
    await click(byLabel("Settings"));
    await click(get("settings-open-gateway"));
    await waitFor(() => {
      const select = find("provider-select");
      return (
        select instanceof HTMLSelectElement &&
        Array.from(select.options).some((option) => option.value === "openai-api")
      );
    }, "the provider list");
    await type(get("provider-select"), "openai-api");
    await waitFor(() => find("provider-model") instanceof HTMLInputElement, "the model name field");
    await type(get("provider-key"), "fixture-key");
    await click(get("provider-save"));
    await waitFor(
      () => find("provider-model") instanceof HTMLSelectElement,
      "the model list after the key",
    );
    expect(find("provider-key")).not.toBeNull();
    expect(text()).not.toContain("This provider signs in on the gateway.");
    expect(get("provider-key-status").textContent).toContain("A key is saved on the gateway.");
    expect(get("provider-key-status").textContent).toContain("Leave blank to keep the saved key.");
    expect(find("provider-remove")).not.toBeNull();
    expect((get("provider-key") as HTMLInputElement).value).toBe("");
    expect(text()).not.toContain("fixture-key");

    await type(get("provider-key"), nextKey);
    await click(get("provider-save"));
    const started = Date.now();
    let log = await envLog();
    const replaced = () =>
      log.some(
        (entry) => entry.op === "set" && entry.key === "OPENAI_API_KEY" && entry.value === nextKey,
      ) && (get("provider-key") as HTMLInputElement).value === "";
    while (!replaced()) {
      if (Date.now() - started > 4000) throw new Error("timed out waiting for the replacement key");
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
      log = await envLog();
    }
    expect((get("provider-key") as HTMLInputElement).value).toBe("");
    expect(text()).not.toContain(nextKey);
    expect(text()).not.toContain("fixture-key");
    expect(get("provider-key-status").textContent).toContain("A key is saved on the gateway.");
    expect(find("provider-remove")).not.toBeNull();
    const stored = await fetch(`${ORIGIN}/mock/provider`, { credentials: "include" }).then(
      (response) => response.json(),
    );
    expect(stored).toMatchObject({
      provider: "openai-api",
      model: "example-small",
      keys: { OPENAI_API_KEY: true },
    });
    expect(JSON.stringify(stored)).not.toContain(nextKey);

    const beforeBlank = await envLog();
    await click(get("provider-save"));
    await waitFor(() => get("provider-save").textContent === "Save provider", "the blank save");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(await envLog()).toEqual(beforeBlank);

    await click(get("provider-remove"));
    await click(get("provider-remove-yes"));
    await waitFor(
      () => (find("provider-key-status")?.textContent ?? "").includes("No key saved yet."),
      "the removed key",
    );
    const removed = await envLog();
    expect(removed.at(-1)).toEqual({ op: "delete", key: "OPENAI_API_KEY" });
    expect(find("provider-remove")).toBeNull();
    expect(text()).not.toContain(nextKey);

    await click(get("settings-close"));
    expect(find("settings")).toBeNull();
  });

  it("shows the app and gateway versions in About, from the account menu and Settings", async () => {
    await demoSignIn();
    await click(get("account-menu"));
    await click(get("account-about"));
    await waitFor(() => find("about") !== null, "the about dialog");
    expect(get("about-version").textContent).toContain(`Version ${__APP_VERSION__}`);
    expect(get("about-platform").textContent).toContain("browser preview");
    await waitFor(() => get("about-gateway").textContent === "0.13.0 · 2026-12-01", "the gateway");
    expect(get("about-notes").getAttribute("href")).toBe(
      `https://github.com/ID42Studio/hermes-bot/releases/tag/v${__APP_VERSION__}`,
    );
    expect(get("settings-about").getAttribute("aria-current")).toBe("page");
    expect(document.getElementById("settings-title")?.textContent).toBe("About");
    await click(get("settings-open-general"));
    expect(find("about")).toBeNull();
    expect(find("settings-about")?.textContent).toContain(`Version ${__APP_VERSION__}`);
    await click(get("settings-about"));
    await waitFor(() => find("about") !== null, "About again");
    await click(get("settings-close"));
    expect(find("settings")).toBeNull();
  });

  it("lists the shortcuts on Ctrl+/ and starts a conversation on Ctrl+N", async () => {
    await demoSignIn();
    await press("/", { ctrlKey: true, code: "Slash" });
    await waitFor(() => find("settings-shortcuts") !== null, "the shortcut list");
    expect(document.getElementById("settings-title")?.textContent).toBe("Keyboard shortcuts");
    await click(get("settings-close"));

    expect(host.querySelector(".topbar .titles span")?.textContent).toBe("Continuous chat");
    await press("n", { ctrlKey: true });
    await waitFor(
      () => host.querySelector(".topbar .titles span")?.textContent === "New conversation",
      "the new conversation",
    );
  });

  it("asks before signing out, and cancel keeps the session", async () => {
    await demoSignIn();
    await click(get("account-menu"));
    await click(get("logout"));
    const dialog = get("confirm-logout");
    const cancel = Array.from(dialog.querySelectorAll("button")).find(
      (button) => button.textContent === "Cancel",
    );
    await click(cancel!);
    expect(find("confirm-logout")).toBeNull();
    expect(find("sidebar")).not.toBeNull();

    await click(get("account-menu"));
    await click(get("logout"));
    await submit(get("confirm-logout"));
    await waitFor(() => find("onboarding-server") !== null, "the sign-in form");
    expect(find("sidebar")).toBeNull();
  });

  async function sendChat(value: string) {
    await waitFor(() => get("send").getAttribute("aria-label") === "Send", "the send button");
    await type(get("composer"), value);
    await click(get("send"));
  }

  it("submits one negotiated batch from chat with the edited answers shown on the card", async () => {
    await demoSignIn();
    await sendChat("NEEDS_CLARIFY");
    await waitFor(() => !!find("clarify"), "the batch");
    const card = get("clarify");
    const choice = (label: string) =>
      [...card.querySelectorAll("button")].find((button) => button.textContent === label)!;
    const [tone, sections, deadline] = card.querySelectorAll("input");
    await click(choice("Warm"));
    await type(tone!, "Custom tone");
    await type(sections!, "Other");
    await click(choice("Services"));
    await click(choice("Process"));
    await type(deadline!, "Friday");
    await click(choice("Submit"));
    await waitFor(() => get("send").getAttribute("aria-label") === "Send", "the end of the turn");
    const replies = await fetch(`${ORIGIN}/mock/replies`).then((res) => res.json());
    expect(replies).toEqual([
      {
        id: "srq-1",
        result: {
          answers: { tone: "Custom tone", sections: '["Services","Process"]', q1: "Friday" },
          outcome: "submitted",
        },
        error: null,
      },
    ]);
    expect(mock.state.calls.filter((call) => call.method === "clarify.lock")).toEqual([
      {
        method: "clarify.lock",
        params: { request_id: "srq-1", question_id: "tone", answer: "Warm" },
      },
    ]);
    expect(get("clarify-answered").textContent).toContain("Custom tone");
    expect(choice("Warm").getAttribute("aria-pressed")).toBe("false");
    expect(choice("Services").getAttribute("aria-pressed")).toBe("true");
    expect(choice("Process").getAttribute("aria-pressed")).toBe("true");
  });

  async function openVaultEntry() {
    await demoSignIn();
    await sendChat("NEEDS_XMUSE_VAULT");
    await waitFor(() => !!find("vault-entry-add"), "the XMuse card in chat");
    expect(find("needs-default")?.textContent).toBe("1");
    expect(get("message-list").textContent).toContain("Waiting for your answer");
    expect(get("message-list").textContent).toContain("https://gogogo.xxx.xxx");
    expect(document.querySelector("[data-testid=vault-entry]")).toBeNull();
    await click(get("vault-entry-add"));
    expect(page("vault-entry").getAttribute("role")).toBe("dialog");
    const site = page("vault-entry-site");
    expect(site.tagName).toBe("OUTPUT");
    expect(site.textContent).toBe("https://gogogo.xxx.xxx");
    expect(page("vault-entry").textContent?.split(site.textContent!)).toHaveLength(2);
    await type(page("vault-entry-username"), "fixture-name");
    await type(page("vault-entry-password"), "fixture-pass");
    await type(page("vault-entry-key"), "fixture-key");
  }

  it("answers XMuse from normal chat once, without a follow-up, transcript or reply log", async () => {
    const answer = vi.spyOn(HermesClient.prototype, "answer");
    try {
      await openVaultEntry();
      const save = page("vault-entry-save");
      await act(async () => {
        save.click();
        save.click();
      });
      expect(answer).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^srq-/), {
        ok: true,
        value: {
          origin: "https://gogogo.xxx.xxx",
          username: "fixture-name",
          password: "fixture-pass",
          token_key: "fixture-key",
        },
      });
      await waitFor(() => get("send").getAttribute("aria-label") === "Send", "the end of the turn");
      expect(find("vault-entry-add")).toBeNull();
      expect(find("needs-default")).toBeNull();
      expect(document.querySelector("[data-testid=vault-entry]")).toBeNull();
      const replies = await fetch(`${ORIGIN}/mock/replies`).then((res) => res.json());
      const history = JSON.stringify([
        mock.state.calls,
        mock.state.sessions,
        replies,
        localStorage,
      ]);
      expect(history + document.body.innerHTML).not.toContain("fixture-");
      expect(mock.state.calls.filter((call) => call.method === "prompt.submit")).toHaveLength(1);
      expect(mock.state.calls.some((call) => call.method === "request.answer")).toBe(false);
    } finally {
      answer.mockRestore();
    }
  });

  it("declines an XMuse request for a session outside the current conversation", async () => {
    const attach = vi.spyOn(HermesClient.prototype, "onServerRequest");
    const decline = vi.spyOn(HermesClient.prototype, "decline");
    try {
      await demoSignIn();
      const client = attach.mock.contexts[0];
      if (!(client instanceof HermesClient)) throw new Error("missing chat client");
      await act(async () => {
        await client.submitPrompt({ session_id: "s-welcome", text: "NEEDS_XMUSE_VAULT" });
      });
      await waitFor(
        () => decline.mock.calls.length > 0 || !!find("vault-entry-add"),
        "the request",
      );
      expect(find("vault-entry-add")).toBeNull();
      expect(decline).toHaveBeenCalledExactlyOnceWith("srq-1", "plugin.request");
    } finally {
      attach.mockRestore();
      decline.mockRestore();
    }
  });

  it("keeps the one-time card when opening its sidebar reminder and masks a send failure", async () => {
    await demoSignIn();
    await sendChat("NEEDS_XMUSE_VAULT");
    await waitFor(() => !!find("vault-entry-add"), "the XMuse card");
    await click(get("pending-srq-1"));
    await click(get("vault-entry-add"));
    await type(page("vault-entry-username"), "fixture-name");
    await type(page("vault-entry-password"), "fixture-pass");
    const answer = vi.spyOn(HermesClient.prototype, "answer").mockImplementationOnce(() => {
      throw new Error("fixture-pass");
    });
    try {
      await click(page("vault-entry-save"));
      expect(answer).toHaveBeenCalledOnce();
      expect(text()).toContain("Could not submit the credential form");
      expect(document.body.innerHTML).not.toContain("fixture-pass");
      expect(find("vault-entry-add")).toBeNull();
    } finally {
      answer.mockRestore();
    }
  });

  it.each(["s-bot-default", "s-files"])(
    "closes the drawer without resuming or cancelling the active XMuse card on %s",
    async (id) => {
      await demoSignIn();
      if (id === "s-files") await openNotebookFiles();
      await sendChat("NEEDS_XMUSE_VAULT");
      await waitFor(() => !!find("vault-entry-add"), "the XMuse card");
      const answer = vi.spyOn(HermesClient.prototype, "answer");
      const request = vi.spyOn(HermesClient.prototype, "request");
      try {
        await click(get("menu"));
        expect(get("sidebar").classList.contains("open")).toBe(true);
        await click(get(`session-${id}`).querySelector<HTMLButtonElement>(".selected")!);
        expect(get("sidebar").classList.contains("open")).toBe(false);
        expect(request).not.toHaveBeenCalledWith("session.resume", {
          profile: "default",
          session_id: id,
        });
        expect(answer).not.toHaveBeenCalled();
        await click(get("vault-entry-add"));
        expect(page("vault-entry").getAttribute("role")).toBe("dialog");
        await click(get("session-s-budget").querySelector("button")!);
        expect(answer).toHaveBeenCalledExactlyOnceWith("srq-1", { ok: true, value: null });
        expect(find("vault-entry-add")).toBeNull();
        expect(document.querySelector("[data-testid=vault-entry]")).toBeNull();
      } finally {
        answer.mockRestore();
        request.mockRestore();
      }
    },
  );

  it.each(["history", "new", "timeout", "disconnect"])(
    "retires the XMuse form and clears inputs on %s",
    async (end) => {
      const answer = vi.spyOn(HermesClient.prototype, "answer");
      try {
        await openVaultEntry();
        const old = page("vault-entry-password") as HTMLInputElement;
        const start = mock.state.calls.length;
        if (end === "history") await openNotebookFiles();
        if (end === "new") {
          await click(get("history-new"));
          await waitFor(() => !!find("history-back"), "new conversation");
        }
        if (end === "timeout") {
          await act(async () => {
            await fetch(`${ORIGIN}/mock/inject`, {
              method: "POST",
              body: JSON.stringify({
                session_id: "s-bot-default",
                type: "request.cancel",
                payload: { id: "srq-1", method: "plugin.request", reason: "timeout" },
              }),
            });
          });
          await waitFor(() => !old.isConnected, "the withdrawn form");
        }
        if (end === "disconnect") {
          await act(async () => {
            await fetch(`${ORIGIN}/mock/hold`, { method: "POST" });
            await fetch(`${ORIGIN}/mock/drop`, { method: "POST" });
          });
          await waitFor(
            () =>
              mock.state.calls.slice(start).some((call) => call.method === "session.events.since"),
            "held replay",
          );
        }
        expect(old.isConnected).toBe(false);
        expect(old.value).toBe("");
        expect(find("needs-default")).toBeNull();
        expect(find("vault-entry-add")).toBeNull();
        if (end === "history" || end === "new") {
          expect(answer).toHaveBeenCalledExactlyOnceWith("srq-1", { ok: true, value: null });
          await click(get("history-back"));
          await waitFor(
            () =>
              !(get("composer") as HTMLTextAreaElement).disabled &&
              !!find("message-list")?.textContent?.includes("NEEDS_XMUSE_VAULT"),
            "the original conversation",
          );
        } else {
          expect(answer).not.toHaveBeenCalled();
        }
        if (end === "disconnect") {
          await act(async () => {
            await fetch(`${ORIGIN}/mock/release`, { method: "POST" });
          });
          await waitFor(
            () =>
              mock.state.calls.slice(start).some((call) => call.method === "groups.capabilities"),
            "the restored conversation",
          );
        }
        expect(find("vault-entry-add")).toBeNull();
        expect(document.querySelector("[data-testid=vault-entry]")).toBeNull();
      } finally {
        answer.mockRestore();
      }
    },
  );

  it("answers a vault login and a secret in secure windows", async () => {
    await demoSignIn();
    await sendChat("NEEDS_VAULT_SAVE");
    await waitFor(() => document.querySelector("[data-testid=vault-save]") !== null, "save login");
    expect(document.body.textContent).toContain("notes");
    expect(document.body.textContent).toContain("http://127.0.0.1:9");
    expect((page("vault-save-password") as HTMLInputElement).type).toBe("password");
    expect((page("vault-save-submit") as HTMLButtonElement).disabled).toBe(true);
    await type(page("vault-save-identifier"), "ada@example.test");
    await type(page("vault-save-password"), "fixture-pw");
    expect(document.body.textContent).not.toContain("fixture-pw");
    await click(page("vault-save-submit"));
    await waitFor(
      () =>
        document.querySelector("[data-testid=vault-save]") === null &&
        text().includes("Got it: NEEDS_VAULT_SAVE"),
      "the reply after saving",
    );
    expect(document.body.textContent).not.toContain("fixture-pw");
    expect(text()).not.toContain("fixture-pw");
    const replies = (await fetch(`${ORIGIN}/mock/replies`).then((response) =>
      response.json(),
    )) as Array<{ result?: { value?: string } }>;
    const saved = replies.find(
      (reply) =>
        typeof reply.result?.value === "string" && reply.result.value.includes("fixture-pw"),
    );
    expect(JSON.parse(saved?.result?.value ?? "{}")).toEqual({
      identifier: "ada@example.test",
      password: "fixture-pw",
    });
    const calls = JSON.stringify(
      await fetch(`${ORIGIN}/mock/calls`).then((response) => response.json()),
    );
    expect(calls).not.toContain("fixture-pw");

    await sendChat("NEEDS_SECRET");
    await waitFor(() => document.querySelector("[data-testid=secret-env]") !== null, "the secret");
    expect(page("secret-env").textContent).toBe("SERVICE_TOKEN");
    expect(document.body.textContent).toContain("Enter the service token.");
    expect(host.querySelector("[data-testid=secret]")).toBeNull();
    await type(page("secret-input"), "fixture-token");
    expect(document.body.textContent).not.toContain("fixture-token");
    await click(page("secret-input").closest("form")!.querySelector("button.primary")!);
    await waitFor(
      () =>
        document.querySelector("[data-testid=secret]") === null &&
        text().includes("Got it: NEEDS_SECRET"),
      "the reply after the secret",
    );
    expect(document.body.textContent).not.toContain("fixture-token");
  });

  it("keeps a sudo prompt inline and can leave a vault locked", async () => {
    await demoSignIn();
    await sendChat("NEEDS_SUDO");
    await waitFor(() => find("sudo") !== null, "the sudo card");
    expect(get("sudo").tagName).toBe("ARTICLE");
    expect(document.querySelector("[role=dialog]")).toBeNull();
    await type(get("sudo-input"), "fixture-sudo");
    await click(get("sudo").querySelector("button.primary")!);
    await waitFor(() => text().includes("Got it: NEEDS_SUDO"), "the reply after sudo");
    expect(text()).not.toContain("fixture-sudo");

    await sendChat("NEEDS_VAULT_UNLOCK");
    await waitFor(() => document.querySelector("[data-testid=vault-unlock]") !== null, "unlock");
    expect(document.body.textContent).toContain("Unlock Notes");
    const keep = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Keep locked",
    );
    if (!(keep instanceof HTMLButtonElement)) throw new Error("missing keep locked");
    await click(keep);
    await waitFor(
      () => document.querySelector("[data-testid=vault-unlock]") === null,
      "unlock closed",
    );
    const replies = (await fetch(`${ORIGIN}/mock/replies`).then((response) =>
      response.json(),
    )) as Array<{ result?: { value?: string } }>;
    expect(replies.some((reply) => reply.result?.value === "")).toBe(true);

    await sendChat("NEEDS_VAULT_CODE");
    await waitFor(() => document.querySelector("[data-testid=vault-code]") !== null, "the code");
    expect(document.body.textContent).toContain("Code from the sign-in message.");
    expect((page("vault-code-input") as HTMLInputElement).type).toBe("password");
    await type(page("vault-code-input"), "123456");
    expect(document.body.textContent).not.toContain("123456");
    await click(page("vault-code-submit"));
    await waitFor(() => text().includes("Got it: NEEDS_VAULT_CODE"), "the reply after the code");
    expect(document.body.textContent).not.toContain("123456");
    expect(text()).not.toContain("123456");
  });

  it("lands on the bots list after a phone cold start and returns there from a chat", async () => {
    installOverlayEscape();
    document.documentElement.classList.add("android");
    try {
      await act(async () => root.unmount());
      root = createRoot(host);
      await act(async () => root.render(<App />));
      await waitFor(() => find("onboarding-server") !== null, "the sign-in form");
      await demoSignIn();
      expect(get("sidebar").classList.contains("open")).toBe(true);

      await press("Escape");
      expect(get("sidebar").classList.contains("open")).toBe(true);

      await openNotebookFiles();
      expect(get("sidebar").classList.contains("open")).toBe(false);
      await click(get("menu"));
      expect(get("sidebar").classList.contains("open")).toBe(true);

      await click(get("bot-pesquisa"));
      await waitFor(
        () => host.querySelector(".topbar .titles strong")?.textContent === "Pesquisa",
        "the Pesquisa title",
      );
      expect(get("sidebar").classList.contains("open")).toBe(false);

      await press("Escape");
      expect(get("sidebar").classList.contains("open")).toBe(true);

      await enterPlanning();
      expect(get("sidebar").classList.contains("open")).toBe(false);
      await click(get("menu"));
      expect(get("sidebar").classList.contains("open")).toBe(true);
    } finally {
      document.documentElement.classList.remove("android");
    }
  });
});
