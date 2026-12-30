/**
 * @vitest-environment happy-dom
 * @vitest-environment-options {"url": "http://127.0.0.1:18741/"}
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WS from "ws";
import { startMock } from "../../mock/gateway.mjs";
import * as staging from "../attach/stage";
import { renameProfileOnServer, sideCall } from "../bridge/link";
import { INDICATOR_GRACE_MS } from "../chat/indicator";
import { declinedValue, saveLoginAnswer } from "../chat/native";
import { HermesClient } from "../protocol/client";
import { RpcError } from "../protocol/frames";
import { useChat } from "./useChat";
import type { HistorySnapshot } from "./useSessionHistory";

// The page origin above and the mock port must match: the browser build talks to
// the gateway same-origin, with the session cookie held by the page.
const PORT = 18741;
const ORIGIN = `http://127.0.0.1:${PORT}`;

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

type Chat = ReturnType<typeof useChat>;

const hook: { current: Chat | null } = { current: null };

function Probe() {
  hook.current = useChat();
  return null;
}

function chat(): Chat {
  if (!hook.current) throw new Error("useChat did not render");
  return hook.current;
}

async function waitFor(check: (chat: Chat) => boolean, label: string, timeoutMs = 4000) {
  const started = Date.now();
  while (!check(chat())) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
  }
}

async function waitUntil(check: () => Promise<boolean>, label: string, timeoutMs = 4000) {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
  }
}

async function run<T>(work: (chat: Chat) => Promise<T> | T): Promise<T> {
  let out: T | undefined;
  await act(async () => {
    out = await work(chat());
  });
  return out as T;
}

function messages(chat: Chat, role: "user" | "assistant"): string[] {
  return chat.items
    .filter((item) => item.kind === "message" && item.role === role)
    .map((item) => item.text);
}

describe("useChat against the mock gateway", () => {
  let mock: Awaited<ReturnType<typeof startMock>>;
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    localStorage.clear();
    mock = await startMock({ port: PORT });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(<Probe />));
    await waitFor((chat) => chat.phase !== "boot", "boot to settle");
  });

  afterEach(async () => {
    // Sign out first so the reconnect loop stops before the gateway goes away.
    if (hook.current?.phase === "chat") await run((chat) => chat.logout());
    await act(async () => root.unmount());
    host.remove();
    hook.current = null;
    await mock.close();
  });

  async function signIn(password = "demo", username = "demo") {
    return run((chat) => chat.connectWith({ serverUrl: ORIGIN, username, password }));
  }

  async function oldQuote() {
    const rows = await run((chat) => chat.loadHistory(""));
    return rows.find((row) => row.title === "Old quote")!;
  }

  async function control(action: "hold" | "drop" | "release") {
    await act(async () => {
      await fetch(`${ORIGIN}/mock/${action}`, { method: "POST" });
    });
  }

  async function holdReplay() {
    const start = mock.state.calls.length;
    await control("hold");
    await control("drop");
    await waitFor(
      (chat) =>
        chat.status === "reconnecting" &&
        mock.state.calls.slice(start).some((call) => call.method === "session.events.since"),
      "the held replay",
    );
  }

  async function holdResumeReply(id: string, reopenBot?: string) {
    await holdReplay();
    if (reopenBot) await run((chat) => chat.selectProfile(reopenBot));
    // The gateway replies synchronously. Withhold just the selected record's snapshot.
    let held: { socket: WS; deliver: () => void } | undefined;
    const start = mock.state.calls.length;
    const original = WS.prototype.send;
    const send = vi.spyOn(WS.prototype, "send").mockImplementation(function (this: WS, ...args) {
      const call = mock.state.calls.slice(start).at(-1);
      if (!held && call?.method === "session.resume" && call.params.session_id === id) {
        held = { socket: this, deliver: () => original.apply(this, args) };
        return;
      }
      original.apply(this, args);
    });
    try {
      await control("release");
      await waitFor(
        (chat) => !!held && (reopenBot ? chat.status === "open" : chat.historyPending),
        "the pending resume reply",
      );
      return held!;
    } finally {
      send.mockRestore();
    }
  }

  async function dropAndReconnect() {
    const start = mock.state.calls.length;
    await control("drop");
    // The previous socket may still look open until the close event arrives.
    await waitFor(
      (chat) =>
        chat.status === "open" &&
        !chat.historyPending &&
        mock.state.calls.slice(start).some((call) => call.method === "groups.capabilities"),
      "the reconnect",
      8000,
    );
  }

  it("boots into onboarding when no login is saved", () => {
    expect(chat().phase).toBe("onboarding");
    expect(chat().status).toBe("idle");
    expect(chat().tauri).toBe(false);
    expect(chat().drawerOpen).toBe(false);
  });

  it("keeps onboarding and reports the failure on a wrong password", async () => {
    const failure = await signIn("wrong");
    expect(failure?.code).toBe("invalid_credentials");
    expect(chat().phase).toBe("onboarding");
    expect(chat().status).toBe("closed");
    expect(chat().failure?.code).toBe("invalid_credentials");
    expect(chat().serverUrl).toBe(ORIGIN);
    expect(chat().username).toBe("demo");
  });

  it("signs in, lists the bots and opens the default bot's chat", async () => {
    expect(await signIn()).toBeNull();
    expect(chat().phase).toBe("chat");
    expect(chat().status).toBe("open");
    expect(chat().failure).toBeNull();
    expect(chat().profiles.map((row) => row.name)).toEqual(["default", "pesquisa"]);
    expect(chat().profile).toBe("default");
    expect(chat().surface).toBe("bot");
    expect(chat().sessionId).toBeTruthy();
    await waitFor((chat) => !chat.historyPending, "history");
    expect(messages(chat(), "user")).toContain("Hi, what can you do?");
  });

  it("stops a late browser login before ticket minting and forgets the target on logout", async () => {
    const send = globalThis.fetch.bind(globalThis);
    const requests: string[] = [];
    let release!: () => void;
    let phase = "first";
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let paused = false;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const response = await send(input, init);
      if (phase === "first" && url.pathname === "/auth/password-login" && response.ok) {
        paused = true;
        await gate;
      }
      if (url.pathname.endsWith("socket-ticket") || init?.method === "PATCH") {
        requests.push(`${phase} ${url.pathname} ${init?.credentials} ${response.status}`);
      }
      return response;
    });
    try {
      let late!: Promise<unknown>;
      act(() => {
        late = chat().connectWith({ serverUrl: ORIGIN, username: "demo", password: "demo" });
      });
      await waitFor(() => paused, "first login response");
      await run((chat) => chat.logout());
      phase = "second";
      expect(await signIn()).toBeNull();
      expect(chat().status).toBe("open");
      phase = "late";
      await act(async () => {
        release();
        await late;
      });
      expect(chat().status).toBe("open");
      phase = "current";
      await renameProfileOnServer("default", "Current");
      await run((chat) => chat.logout());
      phase = "after logout";
      const refused = await renameProfileOnServer("default", "Unexpected").then(
        () => false,
        (error: unknown) => (error as { code?: string }).code === "unauthorized",
      );
      expect({ requests, refused }).toEqual({
        requests: [
          "second /api/webapp/socket-ticket include 200",
          "current /api/profiles/default include 200",
        ],
        refused: true,
      });
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it.each(["leave", "unmount"])("stops browser relay calls on %s", async (end) => {
    await signIn();
    const list = () => sideCall("homelab", "profiles.list", {});
    await expect(list()).resolves.toMatchObject({ profiles: [{ display_name: "Atlas" }] });
    if (end === "leave") await run((chat) => chat.switchGateway("homelab"));
    else await act(async () => root.unmount());
    await expect(list()).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("switches bots and keeps each bot's transcript apart", async () => {
    await signIn();
    await waitFor((chat) => !chat.historyPending, "default history");
    const defaultSession = chat().sessionId;
    const defaultItems = chat().items.map((item) => item.id);

    let opening: Promise<void>;
    act(() => {
      opening = chat().selectProfile("pesquisa");
    });
    expect(chat().historyPending).toBe(true);
    expect(chat().items).toEqual([]);
    await act(async () => opening);
    await waitFor((chat) => !chat.historyPending, "pesquisa history");
    expect(chat().profile).toBe("pesquisa");
    expect(chat().sessionId).toBeTruthy();
    expect(chat().sessionId).not.toBe(defaultSession);
    expect(chat().drawerOpen).toBe(false);

    await run((chat) => chat.selectProfile("default"));
    await waitFor((chat) => !chat.historyPending, "default history again");
    expect(chat().sessionId).toBe(defaultSession);
    expect(chat().items.map((item) => item.id)).toEqual(defaultItems);
  });

  async function failLookup(method: string, action: () => Promise<void>) {
    const original = HermesClient.prototype.request;
    const request = vi.spyOn(HermesClient.prototype, "request").mockImplementation(async function (
      this: HermesClient,
      name,
      ...args
    ) {
      if (name === method) throw new RpcError({ code: 4001, message: "lookup refused" });
      return original.call(this, name, ...args);
    });
    try {
      await action();
      expect(request.mock.calls.filter(([name]) => name === method)).toHaveLength(2);
    } finally {
      request.mockRestore();
    }
  }

  it.each([
    ["session.list", "pesquisa"],
    ["profiles.list", "default"],
  ])("blocks sending after %s fails until retry succeeds", async (method, profile) => {
    await signIn();
    const start = mock.state.calls.length;
    await failLookup(method, () =>
      method === "session.list" ? run((chat) => chat.selectProfile(profile)) : dropAndReconnect(),
    );
    expect(chat().status).toBe("open");
    expect(chat().profile).toBe(profile);
    expect(chat().sessionId).toBeNull();
    expect(chat().historyPending).toBe(false);
    expect(chat().chatLookupFailed).toBe(true);
    expect(chat().actionError).toContain(method);
    expect(await run((chat) => chat.send("do not deliver"))).toBe(false);
    await run((chat) => chat.retryChat());
    expect(chat().sessionId).toBe(`s-bot-${profile}`);
    expect(chat().chatLookupFailed).toBe(false);
    expect(chat().actionError).toBe("");
    const calls = mock.state.calls.slice(start);
    expect(calls.some((call) => ["session.create", "prompt.submit"].includes(call.method))).toBe(
      false,
    );
  });

  it("reports an opening failure after profile lookup advances the session generation", async () => {
    await failLookup("session.list", async () => {
      expect(await signIn()).toBeNull();
    });
    expect(chat().chatLookupFailed).toBe(true);
    expect(chat().actionError).toContain("session.list");
    await run((chat) => chat.retryChat());
    expect(chat().sessionId).toBe("s-bot-default");
    expect(chat().actionError).toBe("");
  });

  it.each(["success", "failure"])("ignores a late first profile lookup %s", async (outcome) => {
    await signIn();
    const next = await oldQuote();
    await run((chat) => chat.startConversation("Previous record"));
    const profiles = chat().profiles;
    const original = HermesClient.prototype.request;
    const request = vi
      .spyOn(HermesClient.prototype, "request")
      .mockImplementationOnce(async function (this: HermesClient, method, params) {
        const result =
          outcome === "success" ? await original.call(this, method, params) : undefined;
        await chat().openStoredSession(next);
        if (outcome === "failure") throw new RpcError({ code: 4001, message: "lookup refused" });
        return result;
      });
    try {
      await run((chat) => chat.retryChat());
      expect(request.mock.calls.filter(([name]) => name === "profiles.list")).toHaveLength(1);
      expect(chat().sessionId).toBe(next.id);
      expect(chat().profiles).toBe(profiles);
      expect(chat().actionError).toBe("");
    } finally {
      request.mockRestore();
    }
  });

  it("keeps late profile retry errors off the newly opened record", async () => {
    await signIn();
    const rows = await run((chat) => chat.loadHistory(""));
    const first = rows.find((row) => row.title === "Old quote")!;
    const next = rows.find((row) => row.title === "Notebook files")!;
    await run((chat) => chat.openStoredSession(first));
    await failLookup("profiles.list", async () => {
      expect(await signIn()).toBeNull();
    });
    expect(chat().chatLookupFailed).toBe(true);
    expect(chat().actionError).toContain("profiles.list");

    const refusal = new RpcError({ code: 4001, message: "lookup refused" });
    const request = vi
      .spyOn(HermesClient.prototype, "request")
      .mockRejectedValueOnce(refusal)
      .mockImplementationOnce(async () => {
        await chat().openStoredSession(next);
        throw refusal;
      });
    try {
      await run((chat) => chat.retryChat());
      expect(request.mock.calls.slice(0, 2)).toMatchObject([
        ["profiles.list", {}],
        ["profiles.list", { include_sessions: false }],
      ]);
      expect(chat().sessionId).toBe(next.id);
      expect(chat()).toMatchObject({
        historyPending: false,
        chatLookupFailed: false,
        actionError: "",
      });
    } finally {
      request.mockRestore();
    }
  });

  it("sends a message and shows the streamed reply", async () => {
    await signIn();
    await waitFor((chat) => !chat.historyPending, "history");
    const sent = await run((chat) => chat.send("plan the week"));
    expect(sent).toBe(true);
    expect(messages(chat(), "user")).toContain("plan the week");
    await waitFor(
      (chat) => messages(chat, "assistant").includes("Got it: plan the week") && !chat.streaming,
      "the streamed reply",
    );
    expect(chat().actionError).toBe("");
  });

  it("refuses empty drafts and sends only a /btw with a body", async () => {
    await signIn();
    await waitFor((chat) => !chat.historyPending, "history");
    const before = chat().items.length;
    expect(await run((chat) => chat.send("   "))).toBe(false);
    expect(await run((chat) => chat.send(" /btw  "))).toBe(false);
    expect(await run((chat) => chat.send("/btw when?"))).toBe(true);
    expect(chat().items.length).toBe(before);
    expect(mock.state.calls.filter((call) => call.method.startsWith("prompt."))).toMatchObject([
      { method: "prompt.btw", params: { session_id: chat().sessionId, text: "when?" } },
    ]);
  });

  const file = {
    id: "note",
    kind: "file",
    name: "note.txt",
    size: 6,
    mime: "text/plain",
    progress: 100,
    error: "",
    uploadedPath: "/uploads/note.txt",
  } as const;

  it("acknowledges a submitted prompt after switching without clearing the new error", async () => {
    await signIn();
    const next = await oldQuote();
    const previous = chat().sessionId;
    const original = HermesClient.prototype.submitPrompt;
    const submit = vi
      .spyOn(HermesClient.prototype, "submitPrompt")
      .mockImplementationOnce(async function (this: HermesClient, params) {
        const receipt = await original.call(this, params);
        await chat().openStoredSession(next);
        chat().noteAction("current", new Error("keep this"));
        return receipt;
      });
    try {
      const sent = await run((chat) => chat.send("already submitted"));
      expect(chat().sessionId).toBe(next.id);
      expect(chat().actionError).toContain("keep this");
      expect(await run((chat) => chat.retryLive())).toBe(false);
      expect(submit).toHaveBeenCalledTimes(1);
      expect(mock.state.calls.filter((call) => call.method === "prompt.submit")).toMatchObject([
        { params: { session_id: previous, text: "already submitted" } },
      ]);
      expect(sent).toBe(true);
    } finally {
      submit.mockRestore();
    }
  });

  it("keeps retry with its original generation on a late submit failure", async () => {
    await signIn();
    const row = await oldQuote();
    const submit = vi
      .spyOn(HermesClient.prototype, "submitPrompt")
      .mockImplementationOnce(async () => {
        await chat().openStoredSession(row);
        chat().noteAction("current", new Error("keep this"));
        throw new Error("late refusal");
      });
    try {
      expect(await run((chat) => chat.send("private"))).toBe(false);
      expect(chat().actionError).toContain("keep this");
      expect(await run((chat) => chat.retryLive())).toBe(false);
      expect(submit).toHaveBeenCalledTimes(1);
    } finally {
      submit.mockRestore();
    }
  });

  it("allows manual retry of this prompt but not after another file fails to stage", async () => {
    await signIn();
    const submit = vi
      .spyOn(HermesClient.prototype, "submitPrompt")
      .mockRejectedValueOnce(new Error("refused"));
    try {
      expect(await run((chat) => chat.send("original"))).toBe(false);
      expect(chat().live.slots.some((slot) => slot.retry)).toBe(true);
      expect(await run((chat) => chat.retryLive())).toBe(true);
      await waitFor((chat) => !chat.streaming, "retried reply");
      await run((chat) => chat.selectProfile("pesquisa"));
      const stage = vi
        .spyOn(staging, "stageBot")
        .mockRejectedValueOnce(new Error("attachment refused"));
      try {
        expect(await run((chat) => chat.send("", [file]))).toBe(false);
        expect(await run((chat) => chat.retryLive())).toBe(false);
        expect(chat().live.slots.some((slot) => slot.retry)).toBe(false);
      } finally {
        stage.mockRestore();
      }
      expect(mock.state.calls.filter((call) => call.method === "prompt.submit")).toMatchObject([
        { params: { session_id: "s-bot-default", text: "original" } },
      ]);
    } finally {
      submit.mockRestore();
    }
  });

  it("sends a file alone and rejects stale or concurrent submissions", async () => {
    await signIn();
    expect(await run((chat) => chat.send("enqueue", [file], "queue"))).toBe(false);
    expect(await run((chat) => chat.send("/btw ask", [file]))).toBe(false);
    expect(chat().queue).toEqual([]);
    expect(mock.state.calls.some((call) => call.method === "prompt.btw")).toBe(false);
    const row = await oldQuote();
    const [switched] = await run((chat) =>
      Promise.all([chat.send("", [file]), chat.openStoredSession(row)]),
    );
    expect(switched).toBe(false);
    expect(
      await run((chat) => Promise.all([chat.send("", [file]), chat.send("too soon")])),
    ).toEqual([true, false]);
    expect(
      mock.state.calls.filter((call) => ["file.attach", "prompt.submit"].includes(call.method)),
    ).toMatchObject([
      { method: "file.attach", params: { session_id: "s-bot-default" } },
      { method: "file.attach", params: { session_id: row.id } },
      {
        method: "prompt.submit",
        params: { session_id: row.id, text: "@file:/uploads/note.txt\nMEDIA:/uploads/note.txt" },
      },
    ]);
  });

  it("stops a running reply", async () => {
    await signIn();
    await waitFor((chat) => !chat.historyPending, "history");
    // STATUS makes the mock hold the turn for over a second.
    await run((chat) => chat.send("STATUS slow job"));
    await waitFor((chat) => chat.streaming, "the turn to start");
    await run((chat) => chat.interrupt());
    await waitFor(
      (chat) => !chat.streaming && messages(chat, "assistant").includes("Interrompido."),
      "the turn to stop",
    );
    expect(messages(chat(), "assistant")).not.toContain("Got it: STATUS slow job");
  });

  it.each(["recovered", "stale_generation", "denied"])(
    "refreshes only a stale interrupt, once (%s)",
    async (end) => {
      const row = Object.assign(
        mock.state.sessions.default.find((row) => row.title === "Bot Chat")!,
        { generation: 1, running: true },
      );
      await signIn();
      const original = HermesClient.prototype.request;
      const request = vi
        .spyOn(HermesClient.prototype, "request")
        .mockImplementation(async function (this: HermesClient, method, ...args) {
          if (method === "session.interrupt") {
            if (end === "denied") throw new RpcError({ code: 4001, message: end });
            if (row.generation === 1 || end === "stale_generation") row.generation++;
          }
          return original.call(this, method, ...args);
        });
      try {
        await run((chat) => chat.interrupt());
        const first = ["session.interrupt", 1];
        expect(
          request.mock.calls.map(([method, params]) => [method, params?.execution_generation]),
        ).toEqual(
          end === "denied"
            ? [first]
            : [first, ["session.resume", undefined], ["session.interrupt", 2]],
        );
        if (end === "recovered") expect(chat().actionError).toBe("");
        else expect(chat().actionError).toContain(end);
      } finally {
        request.mockRestore();
      }
    },
  );

  it.each(["stay", "switch", "stale"])("keeps stop-send with its owner on %s", async (when) => {
    await signIn();
    const original = HermesClient.prototype.request;
    const request = vi.spyOn(HermesClient.prototype, "request").mockImplementation(async function (
      this: HermesClient,
      method,
      ...args
    ) {
      const result = await original.call(this, method, ...args);
      if (method === "session.interrupt" && when !== "stay" && chat().profile === "default") {
        await chat().selectProfile("pesquisa");
        chat().noteAction("new chat", new Error("keep this"));
        if (when === "stale") throw new RpcError({ code: 4094, message: "stale_generation" });
      }
      return result;
    });
    try {
      const sent = await run((chat) => chat.send("for A", [], "stop-send"));
      expect(sent).toBe(when === "stay");
      const calls = mock.state.calls;
      expect(calls.filter((call) => call.method === "session.interrupt")).toHaveLength(1);
      expect(calls.filter((call) => call.method === "prompt.submit")).toMatchObject(
        when === "stay" ? [{ params: { session_id: "s-bot-default", text: "for A" } }] : [],
      );
      if (when !== "stay") {
        expect(chat().sessionId).toBe("s-bot-pesquisa");
        expect(chat().actionError).toContain("keep this");
      }
    } finally {
      request.mockRestore();
    }
  });

  it("shows an approval prompt and continues after the answer", async () => {
    await signIn();
    await waitFor((chat) => !chat.historyPending, "history");
    await run((chat) => chat.send("NEEDS_APPROVAL deploy"));
    await waitFor((chat) => chat.prompts.some((p) => p.status === "open"), "the approval prompt");
    const prompt = chat().prompts.find((p) => p.status === "open")!;
    expect(prompt.request.method).toBe("approval");
    expect(chat().waiting.length).toBe(1);

    await run((chat) => chat.answer(prompt.request.id, { choice: "once" }));
    expect(chat().waiting.length).toBe(0);
    expect(chat().prompts.find((p) => p.request.id === prompt.request.id)?.status).not.toBe("open");
    await waitFor(
      (chat) => messages(chat, "assistant").includes("Got it: NEEDS_APPROVAL deploy"),
      "the reply after approval",
    );
  });

  it("accepts vault prompts and answers them without writing the secret into the chat", async () => {
    await signIn();
    await waitFor((chat) => !chat.historyPending, "history");

    await run((chat) => chat.send("NEEDS_VAULT_SAVE"));
    await waitFor(
      (chat) => chat.prompts.some((prompt) => prompt.request.method === "vault.save_login"),
      "the save-login prompt",
    );
    const save = chat().prompts.find((prompt) => prompt.request.method === "vault.save_login")!;
    expect(save.request.params).toMatchObject({ origin: "http://127.0.0.1:9", site: "notes" });
    await run((chat) =>
      chat.answer(save.request.id, saveLoginAnswer("ada@example.test", "fixture-pw")),
    );
    expect(chat().waiting).toEqual([]);
    expect(chat().actionError).toBe("");
    await waitUntil(async () => {
      const replies = (await fetch(`${ORIGIN}/mock/replies`).then((response) =>
        response.json(),
      )) as Array<{ result?: { value?: string } }>;
      return replies.some((reply) => {
        if (typeof reply.result?.value !== "string" || !reply.result.value.startsWith("{"))
          return false;
        const body = JSON.parse(reply.result.value) as { identifier?: string; password?: string };
        return body.password === "fixture-pw" && body.identifier === "ada@example.test";
      });
    }, "the save-login reply");
    const calls = (await fetch(`${ORIGIN}/mock/calls`).then((response) =>
      response.json(),
    )) as Array<{
      method: string;
      params: unknown;
    }>;
    expect(JSON.stringify(calls)).not.toContain("fixture-pw");
    expect(JSON.stringify(chat().items)).not.toContain("fixture-pw");
    await waitFor(
      (chat) => messages(chat, "assistant").includes("Got it: NEEDS_VAULT_SAVE"),
      "the reply after saving",
    );
    expect(messages(chat(), "assistant").join("\n")).not.toContain("fixture-pw");

    await fetch(`${ORIGIN}/mock/replies?clear=1`);
    await run((chat) => chat.send("NEEDS_VAULT_UNLOCK"));
    await waitFor(
      (chat) => chat.prompts.some((prompt) => prompt.request.method === "vault.unlock_prompt"),
      "the unlock prompt",
    );
    const unlock = chat().prompts.find(
      (prompt) => prompt.request.method === "vault.unlock_prompt",
    )!;
    expect(unlock.request.params).toMatchObject({ display_name: "Notes" });
    await run((chat) => chat.answer(unlock.request.id, declinedValue()));
    await waitUntil(async () => {
      const replies = (await fetch(`${ORIGIN}/mock/replies`).then((response) =>
        response.json(),
      )) as Array<{ result?: { value?: string } }>;
      return replies.some((reply) => reply.result?.value === "");
    }, "the unlock refusal");
    await waitFor(
      (chat) => messages(chat, "assistant").includes("Got it: NEEDS_VAULT_UNLOCK"),
      "the reply after keeping it locked",
    );

    await fetch(`${ORIGIN}/mock/replies?clear=1`);
    await run((chat) => chat.send("NEEDS_VAULT_CODE"));
    await waitFor(
      (chat) => chat.prompts.some((prompt) => prompt.request.method === "vault.code"),
      "the code prompt",
    );
    const code = chat().prompts.find((prompt) => prompt.request.method === "vault.code")!;
    await run((chat) => chat.answer(code.request.id, { value: "123456" }));
    await waitFor(
      (chat) => messages(chat, "assistant").includes("Got it: NEEDS_VAULT_CODE"),
      "the reply after the code",
    );
    expect(JSON.stringify(chat().items)).not.toContain("123456");
    expect(chat().actionError).toBe("");
  });

  it("still answers a secret with the value and request.answer", async () => {
    await signIn();
    await waitFor((chat) => !chat.historyPending, "history");
    await fetch(`${ORIGIN}/mock/calls?clear=1`);
    await run((chat) => chat.send("NEEDS_SECRET"));
    await waitFor(
      (chat) => chat.prompts.some((prompt) => prompt.request.method === "secret"),
      "the secret prompt",
    );
    const secret = chat().prompts.find((prompt) => prompt.request.method === "secret")!;
    expect(secret.request.params).toMatchObject({
      env_var: "SERVICE_TOKEN",
      prompt: "Enter the service token.",
    });
    await run((chat) => chat.answer(secret.request.id, { value: "fixture-token" }));
    await waitUntil(async () => {
      const calls = (await fetch(`${ORIGIN}/mock/calls`).then((response) =>
        response.json(),
      )) as Array<{ method: string; params: { result?: { value?: string } } }>;
      return calls.some(
        (call) => call.method === "request.answer" && call.params.result?.value === "fixture-token",
      );
    }, "request.answer");
    await waitFor(
      (chat) => messages(chat, "assistant").includes("Got it: NEEDS_SECRET"),
      "the reply after the secret",
    );
    expect(messages(chat(), "assistant").join("\n")).not.toContain("fixture-token");
    expect(chat().actionError).toBe("");
  });

  it("creates a bot and opens its chat", async () => {
    await signIn();
    await run((chat) =>
      chat.createBot({ name: "Notas", description: "Keeps notes", soul: "", color: "#4842b7" }),
    );
    expect(chat().profiles.map((row) => row.name)).toContain("notas");
    expect(chat().profile).toBe("notas");
    expect(chat().surface).toBe("bot");
  });

  it("keeps queued prompts through a display edit and a profile rename", async () => {
    await signIn();
    const rename = (name: string, next: string) =>
      run((chat) => chat.updateBot(name, { name: next, description: "", color: "" }));
    await run((chat) => chat.send("default only", [], "queue"));
    await rename("default", "Home");
    await run((chat) => chat.selectProfile("pesquisa"));
    const id = chat().sessionId;
    await run((chat) => chat.send("renamed only", [], "queue"));
    await expect(rename("pesquisa", "default")).rejects.toThrow();
    expect(chat().queue.map((item) => item.text)).toEqual(["renamed only"]);
    await rename("pesquisa", "notes");
    expect(chat().profile).toBe("notes");
    expect(chat().queue.map((item) => item.text)).toEqual(["renamed only"]);
    await run((chat) => chat.send("first"));
    await waitFor(
      (chat) => messages(chat, "assistant").includes("Got it: renamed only"),
      "renamed queue",
    );
    expect(mock.state.calls.filter((call) => call.method === "prompt.submit")).toMatchObject([
      { params: { profile: "notes", session_id: id, text: "first" } },
      { params: { profile: "notes", session_id: id, text: "renamed only" } },
    ]);
    await run((chat) => chat.selectProfile("default"));
    expect(chat().queue.map((item) => item.text)).toEqual(["default only"]);
  });

  async function twoRooms() {
    await signIn();
    const a = chat().rooms[0]!.room_id;
    await run((chat) => chat.createRoom("Other room", ["default", "pesquisa"]));
    const b = chat().roomId!;
    expect(b).toBeTruthy();
    expect(b).not.toBe(a);
    expect(chat().roomEvents).toEqual([]);
    return { a, b };
  }

  it.each([
    ["groups.log", "success"],
    ["groups.log", "refusal"],
    ["groups.send", "success"],
    ["groups.send", "refusal"],
  ])("isolates a late %s %s after switching rooms", async (target, outcome) => {
    const { a, b } = await twoRooms();
    const loading = target === "groups.log";
    if (!loading) await run((chat) => chat.selectRoom(a));
    const original = HermesClient.prototype.request;
    let intercepted = false;
    const request = vi.spyOn(HermesClient.prototype, "request").mockImplementation(async function (
      this: HermesClient,
      method,
      params,
      timeout,
    ) {
      if (
        intercepted ||
        method !== target ||
        params?.room_id !== a ||
        (loading && params.limit !== 200)
      )
        return original.call(this, method, params, timeout);
      intercepted = true;
      const result =
        outcome === "success" ? await original.call(this, method, params, timeout) : undefined;
      await chat().selectRoom(b);
      chat().noteAction("current", new Error("keep this"));
      if (outcome === "refusal") throw new RpcError({ code: 4114, message: "room not found" });
      return result;
    });
    try {
      if (loading) await run((chat) => chat.selectRoom(a));
      else {
        const sent = await run((chat) => chat.send("only for the first room"));
        expect(sent).toBe(outcome === "success");
        if (sent)
          expect(mock.state.calls.filter((call) => call.method === "groups.send")).toMatchObject([
            { params: { room_id: a } },
          ]);
      }
      expect(intercepted).toBe(true);
      expect(chat().roomId).toBe(b);
      expect(chat().historyPending).toBe(false);
      expect(chat().roomEvents).toHaveLength(0);
      expect(chat().actionError).toContain("keep this");
    } finally {
      request.mockRestore();
    }
  });

  it("does not dispatch a group message after switching during attachment staging", async () => {
    const { a, b } = await twoRooms();
    await run((chat) => chat.selectRoom(a));
    const original = staging.stageRoom;
    const stage = vi.spyOn(staging, "stageRoom").mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      expect(result.notes).toHaveLength(1);
      await chat().selectRoom(b);
      chat().noteAction("current", new Error("keep this"));
      return result;
    });
    try {
      const url = "https://example.test/room";
      const sent = await run((chat) =>
        chat.send("still staging", [
          { id: "link", kind: "url", name: url, url, mime: "", size: 0, progress: 100, error: "" },
        ]),
      );
      expect(chat().roomId).toBe(b);
      expect(mock.state.calls.filter((call) => call.method === "groups.send")).toHaveLength(0);
      expect(sent).toBe(false);
      expect(chat().roomEvents).toHaveLength(0);
      expect(chat().actionError).toContain("keep this");
    } finally {
      stage.mockRestore();
    }
  });

  it.each(["current", "switched"])(
    "reports group upload failure only to the owner (%s)",
    async (end) => {
      const { a, b } = await twoRooms();
      await run((chat) => chat.selectRoom(a));
      const original = staging.stageRoom;
      let refused = false;
      const stage = vi.spyOn(staging, "stageRoom").mockImplementationOnce(async (...args) => {
        try {
          return await original(...args);
        } catch (error) {
          expect(error).toMatchObject({ code: -32601 });
          refused = true;
          if (end === "switched") {
            await chat().selectRoom(b);
            chat().noteAction("current", new Error("keep this"));
          }
          throw error;
        }
      });
      try {
        const sent = await run((chat) =>
          chat.send("room attachment", [
            { ...file, uploadedPath: undefined, bytes: new TextEncoder().encode("notes\n") },
          ]),
        );
        expect(refused).toBe(true);
        expect(sent).toBe(false);
        expect(mock.state.calls.filter((call) => call.method === "groups.send")).toHaveLength(0);
        expect(chat().roomId).toBe(end === "switched" ? b : a);
        expect(chat().actionError).toContain(end === "switched" ? "keep this" : "groups.send");
      } finally {
        stage.mockRestore();
      }
    },
  );

  it.each(["groups.log", "groups.send"])(
    "reports a current %s refusal in the same room",
    async (target) => {
      await signIn();
      const a = chat().rooms[0]!.room_id;
      if (target === "groups.send") await run((chat) => chat.selectRoom(a));
      const original = HermesClient.prototype.request;
      const request = vi
        .spyOn(HermesClient.prototype, "request")
        .mockImplementation(async function (this: HermesClient, method, ...args) {
          if (method === target) throw new RpcError({ code: 4114, message: "room not found" });
          return original.call(this, method, ...args);
        });
      try {
        if (target === "groups.log") await run((chat) => chat.selectRoom(a));
        else expect(await run((chat) => chat.send("current message"))).toBe(false);
        expect(chat().roomId).toBe(a);
        expect(chat().historyPending).toBe(false);
        expect(chat().actionError).toContain(target);
        expect(chat().actionError).toContain("4114");
      } finally {
        request.mockRestore();
      }
    },
  );

  it("opens a room and returns to a bot", async () => {
    await signIn();
    await waitFor((chat) => chat.rooms.length > 0, "the room list");
    const row = await oldQuote();
    const room = chat().rooms[0]!;
    await run((chat) => chat.selectRoom(room.room_id));
    await waitFor((chat) => !chat.historyPending, "the room log");
    expect(chat().surface).toBe("room");
    expect(chat().roomId).toBe(room.room_id);
    expect(chat().activeRoom?.name).toBe(room.name);
    const start = mock.state.calls.length;
    expect(await run((chat) => chat.send("not for a room", [], "queue"))).toBe(false);
    await run((chat) => chat.openStoredSession(row));
    expect(chat().queue).toEqual([]);
    const calls = mock.state.calls.slice(start);
    expect(
      calls.filter((call) =>
        ["session.resume", "prompt.submit", "groups.send"].includes(call.method),
      ),
    ).toEqual([]);
    expect(chat().sessionId).toBeNull();

    await run((chat) => chat.selectProfile("default"));
    await waitFor((chat) => chat.surface === "bot" && !chat.historyPending, "back to the bot");
    expect(chat().roomId).toBeNull();
    expect(chat().sessionId).toBeTruthy();
  });

  it("loads the model list and path completions", async () => {
    await signIn();
    await run((chat) => chat.loadModels());
    expect(chat().models.length).toBeGreaterThan(0);
    const paths = await run((chat) => chat.completePath("@"));
    expect(paths.map((row) => row.text)).toEqual(["@file:", "@folder:", "@url:"]);
    expect(await run((chat) => chat.completePath(""))).toEqual([]);
  });

  it("remembers the language and the side panel choice", async () => {
    await run((chat) => chat.setLocale("pt-BR"));
    expect(chat().locale).toBe("pt-BR");
    expect(document.documentElement.lang).toBe("pt-BR");
    await run((chat) => chat.setLocale("en"));
    expect(document.documentElement.lang).toBe("en");

    await signIn();
    await run((chat) => chat.setTasksOpen(true));
    expect(chat().tasksOpen).toBe(true);
    await run((chat) => chat.setTasksOpen(false));
    expect(chat().tasksOpen).toBe(false);
  });

  it("reconnects after the gateway drops the socket", async () => {
    await signIn();
    await waitFor((chat) => !chat.historyPending, "history");
    const session = chat().sessionId;
    await dropAndReconnect();
    expect(chat().phase).toBe("chat");
    expect(chat().failure).toBeNull();
    expect(chat().sessionId).toBe(session);
  });

  it("falls back to the first available profile, then default for an empty list", async () => {
    await signIn();
    Object.assign(mock.state, { profiles: chat().profiles.slice(1) });
    await dropAndReconnect();
    expect(chat().sessionId).toBe("s-bot-pesquisa");
    Object.assign(mock.state, { profiles: [] });
    await dropAndReconnect();
    expect(chat().sessionId).toBe("s-bot-default");
  });

  it("blocks a stored conversation while its profile is missing", async () => {
    await signIn();
    await run((chat) => chat.startConversation("Private notes"));
    const id = chat().sessionId;
    const profiles = chat().profiles;
    Object.assign(mock.state, { profiles: profiles.slice(1) });
    const start = mock.state.calls.length;
    await dropAndReconnect();
    expect(chat().chatLookupFailed).toBe(true);
    expect(chat().actionError).toContain("profile unavailable");
    await run((chat) => chat.retryChat());
    expect(chat().actionError).toContain("profile unavailable");
    expect(chat().sessionId).toBeNull();
    expect(await run((chat) => chat.send("private"))).toBe(false);
    const calls = mock.state.calls.slice(start);
    expect(
      calls.filter((call) =>
        ["session.resume", "session.create", "prompt.submit"].includes(call.method),
      ),
    ).toEqual([]);
    Object.assign(mock.state, { profiles });
    await run((chat) => chat.retryChat());
    expect(chat().sessionId).toBe(id);
    await dropAndReconnect();
    expect(chat().sessionId).toBe(id);
    expect(chat().actionError).toBe("");
  });

  it("redials if the socket closes again while replay is pending", async () => {
    await signIn();
    await run((chat) => chat.startConversation("Travel"));
    const id = chat().sessionId;
    await holdReplay();
    const start = mock.state.calls.length;
    await control("drop");
    await waitFor(
      (chat) =>
        chat.status === "open" ||
        mock.state.calls.slice(start).some((call) => call.method === "session.events.since"),
      "a new replay",
    );
    expect(chat().status).toBe("reconnecting");
    expect(chat().sessionId).toBeNull();
    await control("release");
    await waitFor((chat) => chat.status === "open" && chat.sessionId === id, "restored chat");
    expect(await run((chat) => chat.send("continue"))).toBe(true);
  });

  it("ignores a late replay gap snapshot after opening another record", async () => {
    await signIn();
    const session_id = chat().sessionId!;
    await fetch(`${ORIGIN}/mock/epoch`, { method: "POST", body: JSON.stringify({ session_id }) });
    // Reopening the bot from the sidebar during replay makes the gap match its live handle.
    const { deliver } = await holdResumeReply(session_id, "default");
    const row = await oldQuote();
    await run((chat) => chat.openStoredSession(row));
    await run((chat) => {
      deliver();
      return chat.loadHistory(""); // A later reply on the same socket drains the held frame.
    });
    expect(chat().sessionId).toBe(row.id);
    expect(messages(chat(), "user")).toEqual(["Keep the quote."]);
  });

  it("redials when the socket closes before the post-replay resume reply", async () => {
    await expectQuoteRecovery(async (id) => {
      const { socket } = await holdResumeReply(id);
      const start = mock.state.calls.length;
      socket.close(4000, "dropped");
      await waitFor(() => socket.readyState === WS.CLOSED, "the socket close during resume");
      await waitFor(
        () => mock.state.calls.slice(start).some((call) => call.method === "client.capabilities"),
        "a new dial after the lost resume reply",
      );
      await waitFor((chat) => chat.status === "open" && !chat.historyPending, "restored quote");
    });
  });

  it("stays offline until resume finishes and lets logout cancel it", async () => {
    await signIn();
    await run((chat) => chat.startConversation("Travel"));
    const { socket } = await holdResumeReply(chat().sessionId!);
    expect(chat().status).toBe("reconnecting");
    await run((chat) => chat.logout());
    await waitFor(() => socket.readyState === WS.CLOSED, "logout during resume");
    expect(chat().phase).toBe("onboarding");
    expect(chat().status).toBe("closed");
    expect(chat().sessionId).toBeNull();
    expect(chat().historyPending).toBe(false);
    expect(chat().failure).toBeNull();
  });

  it("stays signed out when logout cancels a held replay", async () => {
    await signIn();
    await holdReplay();
    await run((chat) => chat.logout());
    await control("release");
    expect(chat().phase).toBe("onboarding");
    expect(chat().status).toBe("closed");
    expect(chat().sessionId).toBeNull();
  });

  it("releases one queued prompt only after the idle grace period", async () => {
    const events = vi.spyOn(HermesClient.prototype, "onEvent");
    try {
      await signIn();
      const [receive] = events.mock.calls[0]!;
      const session_id = chat().sessionId!;
      const report = (running: boolean) =>
        act(() => receive({ type: "session.info", session_id, payload: { running } }));
      report(true);
      await run((chat) => chat.send("next", [], "queue"));
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      report(false);
      act(() => {
        vi.advanceTimersByTime(INDICATOR_GRACE_MS - 1);
      });
      expect(chat().streaming).toBe(true);
      expect(chat().queue.map((item) => item.text)).toEqual(["next"]);
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(chat().streaming).toBe(false);
    } finally {
      vi.useRealTimers();
      events.mockRestore();
    }
    await waitFor(
      (chat) => !chat.streaming && messages(chat, "assistant").includes("Got it: next"),
      "the queued reply after idle",
    );
    expect(chat().queue).toEqual([]);
    expect(mock.state.calls.filter((call) => call.method === "prompt.submit")).toMatchObject([
      { params: { session_id: "s-bot-default", text: "next" } },
    ]);
  });

  it("dispatches queued prompts in order and stops at the empty queue", async () => {
    await signIn();
    await run((chat) => chat.send("second", [], "queue"));
    await run((chat) => chat.send("third", [], "queue"));
    await run((chat) => chat.send("first"));
    await waitFor(
      (chat) => !chat.streaming && messages(chat, "assistant").includes("Got it: third"),
      "the last queued reply",
    );
    const submitted = mock.state.calls.filter((call) => call.method === "prompt.submit");
    expect(submitted.map((call) => call.params.text)).toEqual(["first", "second", "third"]);
    expect(chat().queue).toEqual([]);
  });

  it("keeps an empty queue edit until the user fixes or removes it", async () => {
    await signIn();
    await run((chat) => chat.send("draft", [], "queue"));
    const { id } = chat().queue[0]!;
    await run((chat) => chat.editQueue(id, "   "));
    await run((chat) => chat.send("first"));
    await waitFor(
      (chat) => messages(chat, "assistant").includes("Got it: first") && !chat.streaming,
      "the first reply",
    );
    expect(chat().queue).toEqual([{ id, text: "   " }]);
    expect(mock.state.calls.filter((call) => call.method === "prompt.submit")).toHaveLength(1);
  });

  it("keeps a queued prompt if the session switches while preparing its submission", async () => {
    await signIn();
    const row = await oldQuote();
    await run((chat) => chat.openStoredSession(row));
    await run((chat) => chat.send("draft", [], "queue"));
    const original = staging.stageBot;
    const stage = vi
      .spyOn(staging, "stageBot")
      .mockImplementationOnce(original)
      .mockImplementationOnce(async () => {
        await chat().backToBotChat();
        return { notes: [], files: [] };
      });
    try {
      await run((chat) => chat.send("first"));
      await waitFor((chat) => chat.sessionId === "s-bot-default", "the switch before submit");
      expect(chat().queue).toEqual([]);
      await run((chat) => chat.openStoredSession(row));
      expect(chat().queue.map((item) => item.text)).toEqual(["draft"]);
      expect(mock.state.calls.filter((call) => call.method === "prompt.submit")).toHaveLength(1);
    } finally {
      stage.mockRestore();
    }
  });

  it("does not requeue a dispatched prompt when its acknowledgement is lost", async () => {
    await signIn();
    await run((chat) => chat.send("once", [], "queue"));
    const original = HermesClient.prototype.submitPrompt;
    const submit = vi
      .spyOn(HermesClient.prototype, "submitPrompt")
      .mockImplementationOnce(original)
      .mockImplementationOnce(async function (this: HermesClient, params) {
        await original.call(this, params);
        throw new Error("acknowledgement lost");
      });
    try {
      await run((chat) => chat.send("first"));
      await waitFor(
        (chat) => messages(chat, "assistant").includes("Got it: once") && !chat.streaming,
        "the actual queued reply",
      );
      expect(chat().queue).toEqual([]);
      expect(mock.state.calls.filter((call) => call.method === "prompt.submit")).toHaveLength(2);
    } finally {
      submit.mockRestore();
    }
  });

  it("keeps a queued prompt with its original history when a turn finishes offline", async () => {
    await signIn();
    const rows = await run((chat) => chat.loadHistory(""));
    const row = rows.find((row) => row.title === "Old quote")!;
    await run((chat) => chat.openStoredSession(row));
    await run((chat) => chat.send("STATUS quote"));
    await run((chat) => chat.send("only for the quote", [], "queue"));
    await holdReplay();
    const quote = mock.state.sessions.default.find((session) => session.title === row.title)!;
    await waitFor(
      () => quote.messages.at(-1)?.text === "Got it: STATUS quote",
      "the offline reply",
    );
    await control("release");
    await waitFor((chat) => chat.sessionId === row.id && !chat.streaming, "quote restored");
    expect(chat().queue.map((item) => item.text)).toEqual(["only for the quote"]);

    await run((chat) => chat.backToBotChat());
    expect(rows.find((item) => item.id === chat().sessionId)).toMatchObject({
      id: "s-bot-default",
      botChat: true,
      archived: false,
    });
    expect(chat().viewingStored).toBe(false);
    expect(chat().storedTitle).toBe("");
    await run((chat) => chat.send("default only"));
    await waitFor(
      (chat) => messages(chat, "assistant").includes("Got it: default only") && !chat.streaming,
      "default reply",
    );
    expect(mock.state.calls.filter((call) => call.method === "prompt.submit")).toMatchObject([
      { params: { session_id: row.id, text: "STATUS quote" } },
      { params: { session_id: "s-bot-default", text: "default only" } },
    ]);
    expect(chat().queue).toEqual([]);
    await run((chat) => chat.openStoredSession(row));
    expect(chat().queue.map((item) => item.text)).toEqual(["only for the quote"]);
    await run((chat) => chat.editQueue(chat.queue[0]!.id, "updated quote"));
    await run((chat) => chat.send("continue the quote"));
    await waitFor(
      (chat) => messages(chat, "assistant").includes("Got it: updated quote") && !chat.streaming,
      "the queued reply in the original chat",
    );
    expect(chat().queue).toEqual([]);
  });

  it("does not deliver a stale creation refusal to the current record", async () => {
    await signIn();
    const next = await oldQuote();
    const original = HermesClient.prototype.request;
    let refused = false;
    const request = vi
      .spyOn(HermesClient.prototype, "request")
      .mockImplementationOnce(async function (this: HermesClient, ...args) {
        try {
          return await original.apply(this, args);
        } catch (error) {
          expect(error).toMatchObject({ code: 4062 });
          refused = true;
          await chat().openStoredSession(next);
          chat().noteAction("current", new Error("keep this"));
          throw error;
        }
      });
    try {
      await run((chat) =>
        chat
          .startConversation("Bot Chat")
          .catch((error: unknown) => chat.noteAction("session.create", error)),
      );
      expect(refused).toBe(true);
      expect(chat().sessionId).toBe(next.id);
      expect(chat().actionError).toContain("keep this");
    } finally {
      request.mockRestore();
    }
  });

  it("finishes an outstanding resume when creating another conversation fails", async () => {
    await signIn();
    const row = await oldQuote();
    const [, creation] = await run((chat) =>
      Promise.allSettled([chat.openStoredSession(row), chat.startConversation("Bot Chat")]),
    );
    expect(creation.status).toBe("rejected");
    expect(chat().historyPending).toBe(false);
    expect(chat().sessionId).toBe(row.id);
    expect(chat().storedTitle).toBe(row.title);
  });

  it("ignores a creation reply after selecting another profile", async () => {
    await signIn();
    await run((chat) =>
      Promise.all([chat.startConversation("Trip draft"), chat.selectProfile("pesquisa")]),
    );
    expect(mock.state.sessions.default.some((row) => row.title === "Trip draft")).toBe(true);
    expect(chat().sessionId).toBe("s-bot-pesquisa");
    expect(chat().viewingStored).toBe(false);
    expect(chat().storedTitle).toBe("");
  });

  // Keep the real session and snapshot, varying only the live id in the reply.
  async function withLiveHandle(id: string | undefined, action: (chat: Chat) => Promise<void>) {
    const original = HermesClient.prototype.request<HistorySnapshot>;
    const request = vi
      .spyOn(HermesClient.prototype, "request")
      .mockImplementationOnce(async function (this: HermesClient, ...args) {
        return { ...(await original.call(this, ...args)), session_id: id };
      });
    try {
      await run(action);
    } finally {
      request.mockRestore();
    }
  }

  it.each([undefined, "  "])("blocks a resumed record without a live handle (%j)", async (id) => {
    await signIn();
    const row = await oldQuote();
    await withLiveHandle(id, (chat) => chat.openStoredSession(row));
    expect(chat().sessionId).toBeNull();
    expect(chat().actionError).toContain("session.resume");
    expect(await run((chat) => chat.send("blocked"))).toBe(false);
    expect(mock.state.calls.some((call) => call.method === "prompt.submit")).toBe(false);
  });

  async function expectQuoteRecovery(reconnect: (id: string) => Promise<void>) {
    await signIn();
    const row = await oldQuote();
    await run((chat) => chat.openStoredSession(row));
    expect(chat().sessionId).toBe(row.id);
    const start = mock.state.calls.length;
    await reconnect(row.id);

    expect(chat().sessionId).toBe(row.id);
    expect(chat().viewingStored).toBe(true);
    expect(chat().storedTitle).toBe(row.title);
    expect(messages(chat(), "user")).toEqual(["Keep the quote."]);
    expect(messages(chat(), "assistant")).toEqual(["Quote saved."]);
    expect(await run((chat) => chat.send("revise it"))).toBe(true);
    await waitFor((chat) => messages(chat, "assistant").includes("Got it: revise it"), "reply");
    const calls = mock.state.calls.slice(start);
    expect(calls.filter((call) => call.method === "session.create")).toHaveLength(0);
    expect(calls.filter((call) => call.method === "prompt.submit")).toMatchObject([
      { params: { profile: "default", session_id: row.id, text: "revise it" } },
    ]);
  }

  it("resumes the selected history and sends the next message there exactly once", async () => {
    await expectQuoteRecovery(dropAndReconnect);
  });

  it("keeps the XMuse card by stored record even when its live id names another row", async () => {
    await signIn();
    const rows = await run((chat) => chat.loadHistory(""));
    const row = rows.find((item) => item.title === "Old quote")!;
    const other = rows.find((item) => item.id === "s-files")!;
    await withLiveHandle(other.id, (chat) => chat.openStoredSession(row));
    await run((chat) => chat.send("NEEDS_XMUSE_VAULT"));
    await waitFor((chat) => chat.prompts.length > 0, "the XMuse card");
    const answer = vi.spyOn(HermesClient.prototype, "answer");
    const opened = vi.fn();
    const start = mock.state.calls.length;
    try {
      await run((chat) => chat.openStoredSession(row, opened));
      expect(opened).toHaveBeenCalledOnce();
      expect(chat().sessionId).toBe(other.id);
      expect(chat().selectedRecordId).toBe(row.id);
      expect(answer).not.toHaveBeenCalled();
      expect(mock.state.calls.slice(start).some((call) => call.method === "session.resume")).toBe(
        false,
      );
      await run((chat) => chat.openStoredSession(other));
      expect(answer).toHaveBeenCalledExactlyOnceWith("srq-1", { ok: true, value: null });
      expect(chat().prompts).toEqual([]);
      expect(chat().selectedRecordId).toBe(other.id);
    } finally {
      answer.mockRestore();
    }
  });

  it("restores a stored record after disconnect without reopening its one-time card", async () => {
    await signIn();
    const row = await oldQuote();
    await run((chat) => chat.openStoredSession(row));
    await run((chat) => chat.send("NEEDS_XMUSE_VAULT"));
    await waitFor((chat) => chat.prompts.length > 0, "the XMuse card");
    const answer = vi.spyOn(HermesClient.prototype, "answer");
    try {
      await dropAndReconnect();
      expect(chat().sessionId).toBe(row.id);
      expect(chat().prompts).toEqual([]);
      expect(chat().waiting).toEqual([]);
      expect(answer).not.toHaveBeenCalled();
    } finally {
      answer.mockRestore();
    }
  });

  it("uses the live resume handle but reopens the stored id on the next socket", async () => {
    await signIn();
    const row = await oldQuote();
    // The mock normally returns identical ids. Only the first resume has a distinct handle.
    const request = vi.spyOn(HermesClient.prototype, "request").mockResolvedValueOnce({
      session_id: "live-first",
      stored_session_id: row.id,
    });
    try {
      await run((chat) => chat.openStoredSession(row));
      expect(request).toHaveBeenCalledWith("session.resume", {
        profile: "default",
        session_id: row.id,
      });
      expect(chat().sessionId).toBe("live-first");
      // The mock rejects this unknown handle, but records the actual prompt.submit frame.
      expect(await run((chat) => chat.send("live only"))).toBe(false);
      expect(
        mock.state.calls.find((call) => call.method === "prompt.submit")?.params,
      ).toMatchObject({
        profile: "default",
        session_id: "live-first",
        text: "live only",
      });
    } finally {
      request.mockRestore();
    }
    await dropAndReconnect();
    expect(chat().sessionId).toBe(row.id);
    expect(messages(chat(), "user")).toEqual(["Keep the quote."]);
  });

  it.each([undefined, "live-first"])("creates a record with live handle %j", async (live) => {
    await signIn();
    await run((chat) => chat.setDrawerOpen(true));
    const start = mock.state.calls.length;
    await withLiveHandle(live, (chat) => chat.startConversation("Trip draft"));
    expect(chat().drawerOpen).toBe(false);
    const rows = await run((chat) => chat.loadHistory(""));
    const stored = rows.find((row) => row.title === "Trip draft")!.id;
    expect(chat().storedTitle).toBe("Trip draft");
    expect(chat().sessionId).toBe(live ?? stored);
    // As above, the mock records the distinct handle but only accepts its own id.
    expect(await run((chat) => chat.send("first"))).toBe(!live);
    await run((chat) => chat.setDrawerOpen(true));
    await dropAndReconnect();
    expect(chat().drawerOpen).toBe(true);
    expect(chat().sessionId).toBe(stored);
    expect(chat().storedTitle).toBe("Trip draft");
    const calls = mock.state.calls.slice(start);
    const resumes = calls.filter((call) => call.method === "session.resume");
    expect(resumes.map((call) => call.params.session_id)).toEqual(
      live ? [stored] : [stored, stored],
    );
    expect(calls.filter((call) => call.method === "prompt.submit")).toMatchObject([
      { params: { session_id: live ?? stored, text: "first" } },
    ]);
  });

  it("restores a new conversation without repeating an accepted prompt or its creation", async () => {
    await signIn();
    await run((chat) => chat.startConversation("Trip draft"));
    const id = chat().sessionId;
    expect(await run((chat) => chat.send("STATUS itinerary"))).toBe(true);
    await dropAndReconnect();
    expect(chat().sessionId).toBe(id);
    expect(chat().storedTitle).toBe("Trip draft");
    expect(messages(chat(), "user")).toEqual(["STATUS itinerary"]);
    expect(mock.state.calls.filter((call) => call.method === "session.create")).toHaveLength(1);
    expect(mock.state.calls.filter((call) => call.method === "prompt.submit")).toHaveLength(1);
    await run((chat) => chat.interrupt());
    await run((chat) => chat.selectProfile("pesquisa"));
    await dropAndReconnect();
    expect(chat().sessionId).toBe("s-bot-pesquisa");
    expect(chat().viewingStored).toBe(false);
  });

  it("blocks sending and retries the same record if history cannot be restored", async () => {
    await signIn();
    const rows = await run((chat) => chat.loadHistory(""));
    const row = rows.find((row) => row.title === "Old quote")!;
    await run((chat) =>
      chat.openStoredSession(rows.find((item) => item.title === "Notebook files")!),
    );
    for (const same of [false, true]) {
      let opening: Promise<void>;
      act(() => {
        opening = chat().openStoredSession(row);
      });
      expect(chat().historyPending).toBe(true);
      expect(messages(chat(), "user")).toEqual(same ? ["Keep the quote."] : []);
      await act(async () => opening);
    }
    await run((chat) => chat.changeSession(row.id, { operation: "delete" }));
    const start = mock.state.calls.length;
    await dropAndReconnect();

    expect(chat().sessionId).toBeNull();
    expect(chat().chatLookupFailed).toBe(true);
    expect(chat().actionError).toContain("session.resume");
    expect(await run((chat) => chat.send("do not deliver"))).toBe(false);
    await run((chat) => chat.retryChat());
    expect(chat().sessionId).toBeNull();
    const calls = mock.state.calls.slice(start);
    expect(calls.filter((call) => call.method === "session.resume")).toMatchObject([
      { params: { session_id: row.id } },
      { params: { session_id: row.id } },
    ]);
    expect(calls.some((call) => ["session.create", "prompt.submit"].includes(call.method))).toBe(
      false,
    );
    let back: Promise<void>;
    act(() => {
      back = chat().backToBotChat();
    });
    expect(chat().historyPending).toBe(false);
    expect(messages(chat(), "user")).toContain("Hi, what can you do?");
    expect(messages(chat(), "user")).not.toContain("Keep the quote.");
    await act(async () => back);
    await dropAndReconnect();
    expect(chat().sessionId).toBe("s-bot-default");
    expect(chat().actionError).toBe("");
  });

  it("signs out and clears the chat state", async () => {
    await signIn();
    await run((chat) => chat.startConversation("Trip draft"));
    const previous = chat().sessionId;
    await run((chat) => chat.send("local draft", [], "queue"));
    await run((chat) => chat.setTasksOpen(true));
    await run((chat) => chat.logout());
    expect(chat().phase).toBe("onboarding");
    expect(chat().status).toBe("closed");
    expect(chat().profiles).toEqual([]);
    expect(chat().items).toEqual([]);
    expect(chat().sessionId).toBeNull();
    expect(chat().tasksOpen).toBe(false);
    expect(chat().viewingStored).toBe(false);
    expect(chat().storedTitle).toBe("");
    expect(chat().queue).toEqual([]);

    const start = mock.state.calls.length;
    await signIn();
    expect(chat().sessionId).toBe("s-bot-default");
    expect(mock.state.calls.slice(start).some((call) => call.params.session_id === previous)).toBe(
      false,
    );
    const rows = await run((chat) => chat.loadHistory(""));
    await run((chat) => chat.openStoredSession(rows.find((row) => row.id === previous)!));
    expect(chat().queue).toEqual([]);
  });

  it("invalidates the old handle on same-account replacement but keeps the selection", async () => {
    await signIn();
    await run((chat) => chat.startConversation("Trip draft"));
    const id = chat().sessionId;
    await run((chat) => chat.send("saved", [], "queue"));
    await failLookup("profiles.list", async () => {
      expect(await signIn()).toBeNull();
    });
    expect(chat().status).toBe("open");
    expect(chat().chatLookupFailed).toBe(true);
    expect(chat().actionError).toContain("profiles.list");
    expect(await run((chat) => chat.send("must not leave"))).toBe(false);
    expect(chat().sessionId).toBeNull();
    expect(mock.state.calls.filter((call) => call.method === "prompt.submit")).toHaveLength(0);
    await run((chat) => chat.retryChat());
    expect(chat().sessionId).toBe(id);
    expect(chat().storedTitle).toBe("Trip draft");
    expect(chat().queue.map((item) => item.text)).toEqual(["saved"]);
  });

  it("drops the selected conversation when switching accounts on the same gateway", async () => {
    await signIn();
    await run((chat) => chat.startConversation("Private draft"));
    const previous = chat().sessionId;
    const start = mock.state.calls.length;
    Object.assign(mock.state, { username: "other" });
    expect(await signIn(undefined, "other")).toBeNull();
    expect(chat().viewingStored).toBe(false);
    expect(chat().sessionId).toBe("s-bot-default");
    expect(mock.state.calls.slice(start).some((call) => call.params.session_id === previous)).toBe(
      false,
    );
  });

  it("opens the bots list on a phone cold start and keeps the screen across a resume", async () => {
    document.documentElement.classList.add("android");
    try {
      await act(async () => root.unmount());
      root = createRoot(host);
      await act(async () => root.render(<Probe />));
      await waitFor((chat) => chat.phase !== "boot", "boot to settle");
      expect(chat().drawerOpen).toBe(true);

      await signIn();
      expect(chat().drawerOpen).toBe(true);
      document.dispatchEvent(new Event("visibilitychange"));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      expect(chat().drawerOpen).toBe(true);

      await run((chat) => chat.selectProfile("pesquisa"));
      expect(chat().drawerOpen).toBe(false);
      document.dispatchEvent(new Event("visibilitychange"));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      expect(chat().drawerOpen).toBe(false);
      const stored: string[] = [];
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (key) stored.push(key);
      }
      expect(stored.some((key) => key.toLowerCase().includes("drawer"))).toBe(false);
    } finally {
      document.documentElement.classList.remove("android");
    }
  });
});
