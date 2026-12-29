/**
 * @vitest-environment happy-dom
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { invoke as invokeCommand } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openTauriGateway } from "../bridge/link";
import { clearReturnTo, setReturnTo } from "../connections";
import type { RpcRequest } from "../protocol/frames";
import { useChat } from "./useChat";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

type Chat = ReturnType<typeof useChat>;
const hook: { current: Chat | null } = { current: null };
function Probe() {
  hook.current = useChat();
  return null;
}
const chat = () => hook.current!;

async function waitFor(check: () => boolean, label: string) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > 3000) throw new Error(`timed out waiting for ${label}`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
  }
}

const cloudUrl = "https://cloud.example";
const frame = (id: string, data: unknown) => emit(`gateway://frame/${id}`, JSON.stringify(data));
const ready = { jsonrpc: "2.0", method: "event", params: { type: "gateway.ready" } };
const replies: Record<string, unknown> = {
  "client.capabilities": {},
  "profiles.list": { profiles: [{ name: "default" }] },
  "prompt.submit": { status: "streaming" },
  "session.list": { sessions: [{ title: "Bot Chat", session_id: "b-stored" }] },
  "session.resume": { session_id: "b-live", messages: [] },
  "groups.capabilities": { methods: [] },
};

async function reply(args: unknown) {
  const { socketId, frame: raw } = args as { socketId: string; frame: string };
  const { id, method, params } = JSON.parse(raw) as RpcRequest;
  const result =
    method === "session.resume" && (params as { session_id: string }).session_id === "quote"
      ? { session_id: "quote", messages: [] }
      : replies[method];
  await frame(socketId, { jsonrpc: "2.0", id, result });
}

/** The installed app, with two saved hosts and none signed in. */
function fakeApp(onCommand?: (cmd: string, args: unknown) => Promise<void>) {
  const calls: { cmd: string; args: unknown }[] = [];
  const book = {
    active: "a",
    connections: [
      {
        id: "a",
        name: "Casa",
        auth: "password",
        server_url: "https://casa.example",
        username: "ada",
        color: "#2a3cc7",
        last_used: 2,
        route: "",
        signed_out: true,
      },
      {
        id: "b",
        name: "Cliente X",
        auth: "password",
        server_url: "https://x.example",
        username: "bob",
        color: "#1aa6a6",
        last_used: 1,
        route: "",
        signed_out: true,
      },
    ],
    palette: ["#2a3cc7", "#1aa6a6"],
  };
  const invoke = async (cmd: string, args: unknown) => {
    calls.push({ cmd, args });
    const active = book.connections.find((item) => item.id === book.active)!;
    switch (cmd) {
      case "gateway_connect":
      case "gateway_disconnect":
      case "gateway_send":
        return onCommand?.(cmd, args);
      case "cloud_sign_in": {
        const { serverUrl } = args as { serverUrl: string };
        await onCommand?.(cmd, args);
        book.active = "cloud";
        book.connections.push({
          ...active,
          id: book.active,
          server_url: serverUrl,
          username: "",
          auth: "oauth",
          signed_out: false,
        });
        return { server_url: serverUrl, connection_id: book.active };
      }
      case "credentials_save": {
        const { serverUrl, username } = args as { serverUrl: string; username: string };
        const saved = book.connections.find(
          (item) => item.server_url === serverUrl && item.username === username,
        )!;
        saved.signed_out = false;
        book.active = saved.id;
        return book.active;
      }
      case "credentials_clear":
        await onCommand?.(cmd, args);
        book.connections.find((item) => item.id === book.active)!.signed_out = true;
        return null;
      case "credentials_status":
        if (active.auth === "oauth") await onCommand?.(cmd, args);
        return {
          server_url: active.server_url,
          username: active.username,
          has_password: !active.signed_out && active.auth === "password",
          auth: active.auth,
          has_session: !active.signed_out,
          connection_id: active.id,
          route: active.route,
          name: active.name,
          color: active.color,
        };
      case "connections_list":
        return book;
      case "connections_activate":
        book.active = (args as { id: string }).id;
        return null;
      case "debug_status":
        return { enabled: false, path: "" };
      default:
        return null;
    }
  };
  mockIPC(invoke, { shouldMockEvents: true });
  const gatewayCalls = () =>
    calls.map(({ cmd }) => cmd).filter((cmd) => cmd.startsWith("gateway_"));
  const signIn = (id: string) => {
    const { server_url, username } = book.connections.find((item) => item.id === id)!;
    return chat().connectWith({ serverUrl: server_url, username, password: crypto.randomUUID() });
  };
  return { calls, book, gatewayCalls, signIn };
}

describe("switching saved connections", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    clearMocks();
    clearReturnTo();
  });

  async function bootSaved(onCommand: (cmd: string) => Promise<void>) {
    let socketId = "";
    const app = fakeApp(async (cmd, args) => {
      await onCommand(cmd);
      if (cmd === "gateway_connect") {
        socketId = (args as { socketId: string }).socketId;
        await frame(socketId, ready);
      }
      if (cmd === "gateway_send") await reply(args);
    });
    app.book.connections[0]!.signed_out = false;
    await act(async () => root.render(<Probe />));
    await waitFor(() => chat().status === "open", "saved login");
    const drop = (state = "closed") => emit(`gateway://state/${socketId}`, state);
    return { ...app, drop };
  }

  it("keeps stored history on reauthentication only for the same native connection and route", async () => {
    let refused = false;
    const app = await bootSaved(async (cmd) => {
      if (cmd === "gateway_connect" && refused)
        throw new Error("invalid_credentials|Sign in first");
    });
    await act(async () => {
      await chat().openStoredSession({ id: "quote", title: "Quote", botChat: false });
      await chat().send("private", [], "queue");
      refused = true;
      await app.drop();
    });
    await waitFor(() => chat().phase === "onboarding", "authentication refusal");
    refused = false;
    await act(async () => {
      await app.signIn("a");
    });
    expect(chat().sessionId).toBe("quote");
    expect(chat().queue.map((item) => item.text)).toEqual(["private"]);
    await act(async () => {
      await chat().send("continue");
    });
    const requests = app.calls
      .filter((call) => call.cmd === "gateway_send")
      .map((call) => JSON.parse((call.args as { frame: string }).frame) as RpcRequest);
    expect(requests.filter((call) => call.method === "prompt.submit")).toMatchObject([
      { params: { session_id: "quote", text: "continue" } },
    ]);
    app.book.connections[0]!.route = "other";
    await act(async () => {
      await app.signIn("a");
    });
    expect(chat().viewingStored).toBe(false);
    expect(chat().queue).toEqual([]);
  });

  it("allows the next login during old backoff without reviving the old dial", async () => {
    let attempts = 0;
    const app = await bootSaved(async (cmd) => {
      if (cmd === "gateway_connect" && ++attempts === 2) throw new Error("network|offline");
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => {
        await app.drop("error:network");
      });
      expect(chat().failure?.code).toBe("network");
      await act(async () => {
        await chat().logout();
        await app.signIn("b");
      });
      expect(app.book.active).toBe("b");
      expect(chat().status).toBe("open");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30000);
      });
      expect(attempts).toBe(3);
      expect(chat().status).toBe("open");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not auto-dial conflicting saved logins at boot", async () => {
    const app = fakeApp(async (cmd) => {
      if (cmd === "credentials_status") throw new Error("locked|Conflicting saved sign-ins");
    });
    app.book.connections[0]!.auth = "oauth";
    app.book.connections[0]!.signed_out = false;
    await act(async () => root.render(<Probe />));
    await waitFor(() => chat().phase === "onboarding", "the sign-in form");
    expect(chat().failure?.code).toBe("locked");
    expect(app.gatewayCalls()).toEqual([]);
  });

  it("reports a refused sign-out on onboarding and lets the user retry before another login", async () => {
    let refused = true;
    let release!: () => void;
    const app = await bootSaved(async (cmd) => {
      if (cmd !== "credentials_clear") return;
      if (refused) throw new Error("locked|clear refused");
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await act(async () => {
      await Promise.allSettled([chat().logout()]);
    });
    expect(chat().phase).toBe("onboarding");
    expect(chat().status).toBe("closed");
    expect(app.book.connections[0]!.signed_out).toBe(false);
    const failure = chat().failure;
    await act(async () => {
      expect(await app.signIn("b")).toEqual({ code: "logout", detail: "" });
      expect(await chat().connectCloud(cloudUrl)).toEqual({ code: "logout", detail: "" });
      await chat().switchConnection("b");
    });
    expect(app.book.active).toBe("a");
    expect(
      app.calls.some(({ cmd }) =>
        ["credentials_save", "begin_cloud_login", "connections_activate"].includes(cmd),
      ),
    ).toBe(false);
    refused = false;
    const epoch = chat().identityEpoch;
    let retry!: Promise<void>;
    await act(async () => {
      retry = chat().logout();
    });
    await waitFor(() => !!release, "the second clear");
    const pending = chat().failure;
    await act(async () => {
      release();
      await retry;
    });
    expect(pending).toEqual({ code: "logout", detail: "" });
    expect(chat().identityEpoch).toBe(epoch);
    expect(chat().failure).toBeNull();
    expect(app.book.connections[0]!.signed_out).toBe(true);
    await act(async () => {
      await app.signIn("b");
    });
    expect(app.calls.filter(({ cmd }) => cmd === "credentials_clear")).toHaveLength(2);
    expect(app.book.connections.map((item) => item.signed_out)).toEqual([true, false]);
    expect(app.book.active).toBe("b");
    expect(chat().status).toBe("open");
    expect(chat().failure).toBeNull();
    expect(failure).toEqual({ code: "logout", detail: "" });
  });

  it("keeps the next login when the previous disconnect fails late", async () => {
    let reject!: () => void;
    const app = await bootSaved(async (cmd) => {
      if (cmd === "gateway_disconnect")
        await new Promise<void>((_, fail) => {
          reject = () => fail(new Error("network|refused"));
        });
    });
    let logout!: Promise<void>;
    let login!: Promise<unknown>;
    await act(async () => {
      logout = chat().logout();
      login = app.signIn("b");
    });
    await waitFor(() => !!reject && app.book.active === "b", "the new saved login");
    await act(async () => {
      reject();
      await Promise.all([logout, login]);
    });
    expect(chat().status).toBe("open");
    expect(chat().failure).toBeNull();
    expect(app.book.connections.map((item) => item.signed_out)).toEqual([true, false]);
  });

  it.each(["recover", "logout"])("handles a drop during cancel IPC (%s)", async (end) => {
    const app = await bootSaved(async (cmd) => {
      if (cmd === "cloud_sign_in") throw new Error("cancelled|cancelled by user");
    });
    let release!: () => void;
    const bridge: { invoke: typeof invokeCommand } = Reflect.get(window, "__TAURI_INTERNALS__");
    const { invoke } = bridge;
    const ipc = vi.spyOn(bridge, "invoke").mockImplementation(async (cmd, args, options) => {
      const result = await invoke(cmd, args, options);
      if (cmd === "cancel_cloud_login") {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return result;
    });
    const dials = () => app.gatewayCalls().filter((cmd) => cmd === "gateway_connect").length;
    let login!: Promise<unknown>;
    try {
      act(() => {
        login = chat().connectCloud(cloudUrl);
      });
      await waitFor(() => !!release, "cancel_cloud_login");
      await act(async () => {
        await app.drop();
      });
      expect(chat().status).toBe("reconnecting");
      expect(dials()).toBe(1);
      await act(async () => {
        if (end === "logout") await chat().logout();
        release();
        await expect(login).resolves.toBe("cancelled");
      });
      expect(dials()).toBe(end === "logout" ? 1 : 2);
      expect(chat().status).toBe(end === "logout" ? "closed" : "open");
      if (end === "recover") expect(chat().sessionId).toBe("b-live");
    } finally {
      release?.();
      ipc.mockRestore();
    }
  });

  it.each(["cancelled", "oauth"])(
    "redials a link lost during cloud authorization (%s)",
    async (code) => {
      const app = await bootSaved(async (cmd) => {
        if (cmd === "cloud_sign_in") {
          await app.drop();
          throw new Error(`${code}|refused`);
        }
      });
      await act(async () => {
        await expect(chat().connectCloud(cloudUrl)).resolves.toEqual(
          code === "cancelled" ? code : { code, detail: "refused" },
        );
      });
      expect(app.gatewayCalls().filter((cmd) => cmd === "gateway_connect")).toHaveLength(2);
      expect(chat().status).toBe("open");
      expect(chat().sessionId).toBe("b-live");
    },
  );

  it("buffers native events until subscription and ignores late send failures after close", async () => {
    let id = crypto.randomUUID();
    const state = (value: string) => emit(`gateway://state/${id}`, value);
    const events: string[] = [];
    const handlers = {
      onFrame: (value: string) => events.push(value),
      onClose: () => events.push("lost"),
    };
    let reject!: () => void;
    fakeApp(async (cmd) => {
      if (cmd === "gateway_connect") {
        await state("open");
        await frame(id, ready);
      }
      if (cmd === "gateway_send") {
        await new Promise<void>((resolve) => {
          reject = resolve;
        });
        throw new Error("network");
      }
    });
    const socket = await openTauriGateway(id, () => true);
    await state("error:network");
    socket.subscribe(handlers);
    expect(events).toEqual([JSON.stringify(ready), "lost"]);
    socket.close();
    id = crypto.randomUUID();
    const next = await openTauriGateway(id, () => true);
    next.subscribe(handlers);
    next.send("request");
    next.close();
    await act(async () => {
      reject();
      await state("closed");
    });
    expect(events).toEqual([JSON.stringify(ready), "lost", JSON.stringify(ready)]);
  });

  it("redials once on a native send rejection", async () => {
    let fail = false;
    const app = await bootSaved(async (cmd) => {
      if (cmd === "gateway_send" && fail) {
        fail = false;
        throw new Error("network");
      }
    });
    fail = true;
    await act(async () => {
      expect(await chat().send("/btw question")).toBe(false);
    });
    await waitFor(() => chat().status === "open", "redial after send failure");
    expect(app.gatewayCalls().filter((cmd) => cmd === "gateway_connect")).toHaveLength(2);
  });

  it("opens the sign-in of a connection without its secret, with a way back", async () => {
    const app = fakeApp();
    setReturnTo("b");
    await act(async () => root.render(<Probe />));
    await waitFor(() => chat().phase === "onboarding", "the sign-in form");
    expect(chat().serverUrl).toBe("https://casa.example");
    expect(chat().username).toBe("ada");
    await waitFor(() => chat().connectionBook.connections.length === 2, "the saved list");
    expect(chat().returnConnection?.name).toBe("Cliente X");

    await act(async () => chat().backToConnection());
    expect(app.calls.find((call) => call.cmd === "connections_activate")?.args).toEqual({
      id: "b",
    });
  });

  it("starts a new connection from an empty form and can go back", async () => {
    const app = fakeApp();
    setReturnTo("a", { blankForm: true });
    await act(async () => root.render(<Probe />));
    await waitFor(() => chat().phase === "onboarding", "the sign-in form");
    expect(chat().serverUrl).toBe("");
    expect(chat().username).toBe("");
    await waitFor(() => chat().returnConnection !== null, "the way back");
    expect(chat().returnConnection?.name).toBe("Casa");
    await act(async () => chat().backToConnection());
    expect(app.calls.some((call) => call.cmd === "connections_activate")).toBe(true);
  });

  it.each(["opens", "fails", "cloud"])("cleans up a dial after logout (%s)", async (end) => {
    let finish!: () => void;
    const app = fakeApp(async (cmd) => {
      if (cmd !== "gateway_connect") return;
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      if (end === "fails") throw new Error("network");
    });
    await act(async () => root.render(<Probe />));
    await waitFor(() => chat().phase === "onboarding", "the sign-in form");
    let dial!: Promise<unknown>;
    act(() => {
      dial = end === "cloud" ? chat().connectCloud(cloudUrl) : app.signIn("a");
    });
    await waitFor(() => !!finish, "gateway_connect");
    let logout!: Promise<void>;
    await act(async () => {
      logout = chat().logout();
    });
    expect(chat().status).toBe("closed");
    expect(app.calls.map(({ cmd }) => cmd)).toContain("credentials_clear");
    expect(app.gatewayCalls()).toEqual(["gateway_connect"]);
    await act(async () => {
      finish();
      const [result] = await Promise.all([dial, logout]);
      if (end === "cloud") expect(result).toBe("cancelled");
    });
    expect(app.gatewayCalls()).toEqual(["gateway_connect", "gateway_disconnect"]);
    expect(chat().phase).toBe("onboarding");
    expect(chat().status).toBe("closed");
  });

  it("finishes the old disconnect before dialing another identity", async () => {
    let cleared!: () => void;
    let finish!: () => void;
    const app = fakeApp(async (cmd) => {
      if (cmd === "gateway_connect") throw new Error("invalid_credentials|Sign in first");
      await new Promise<void>((resolve) => {
        if (cmd === "credentials_clear") cleared = resolve;
        else finish = resolve;
      });
    });
    await act(async () => root.render(<Probe />));
    await waitFor(() => chat().phase === "onboarding", "the sign-in form");
    let logout!: Promise<void>;
    let login!: Promise<unknown>;
    await act(async () => {
      logout = chat().logout();
    });
    await waitFor(() => !!finish, "gateway_disconnect");
    await act(async () => {
      login = app.signIn("b");
    });
    expect(app.calls.map(({ cmd }) => cmd)).not.toContain("credentials_save");
    await act(async () => cleared());
    expect(app.calls.map(({ cmd }) => cmd)).toContain("credentials_save");
    expect(app.book.connections[1]!.signed_out).toBe(false);
    expect(app.gatewayCalls()).toEqual(["gateway_disconnect"]);
    await act(async () => {
      finish();
      await Promise.all([logout, login]);
    });
    expect(app.gatewayCalls()).toEqual(["gateway_disconnect", "gateway_connect"]);
    expect(chat().failure?.code).toBe("invalid_credentials");
  });

  it("cancels the pending native cloud login when leaving without a socket", async () => {
    let release!: () => void;
    const app = fakeApp(async (cmd) => {
      if (cmd !== "cloud_sign_in") return;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      throw new Error("cancelled|Sign-in superseded");
    });
    await act(async () => root.render(<Probe />));
    await waitFor(() => chat().phase === "onboarding", "the sign-in form");
    let late!: Promise<unknown>;
    act(() => {
      late = chat().connectCloud(cloudUrl);
    });
    await waitFor(() => !!release, "the browser sign-in");
    try {
      await act(async () => chat().startNewConnection());
      const commands = app.calls.filter(({ cmd }) => cmd.includes("cloud"));
      expect(commands.map(({ cmd }) => cmd)).toEqual([
        "begin_cloud_login",
        "cloud_sign_in",
        "cancel_cloud_login",
      ]);
      const id = (commands[0]!.args as { loginId: string }).loginId;
      expect(id).toBeTruthy();
      expect(commands[1]?.args).toEqual({ loginId: id, serverUrl: cloudUrl });
      expect(commands[2]?.args).toEqual({ loginId: id });
    } finally {
      release();
      await act(async () => {
        await expect(late).resolves.toBe("cancelled");
      });
    }
    expect(app.gatewayCalls()).toEqual(["gateway_disconnect"]);
  });

  it("switches by activating the other connection", async () => {
    const app = fakeApp();
    await act(async () => root.render(<Probe />));
    await waitFor(() => chat().phase === "onboarding", "the sign-in form");
    expect(chat().returnConnection).toBeNull();
    await act(async () => chat().switchConnection("b"));
    expect(app.calls.map((call) => call.cmd)).toEqual(
      expect.arrayContaining(["gateway_disconnect", "connections_activate"]),
    );
    expect(app.book.active).toBe("b");
  });

  it("interrupts a pending native upgrade before activating the other host", async () => {
    let cancel!: () => void;
    const app = fakeApp(async (cmd) => {
      if (cmd === "gateway_disconnect") cancel();
      if (cmd !== "gateway_connect") return;
      await new Promise<void>((resolve) => {
        cancel = resolve;
      });
      throw new Error("cancelled|Gateway connection cancelled");
    });
    await act(async () => root.render(<Probe />));
    await waitFor(() => chat().phase === "onboarding", "the sign-in form");
    let dial!: Promise<unknown>;
    act(() => {
      dial = app.signIn("a");
    });
    await waitFor(() => !!cancel, "gateway_connect");
    await act(async () => {
      await chat().switchConnection("b");
      await dial;
    });
    const switches = app.calls.filter(
      ({ cmd }) => cmd.startsWith("gateway_") || cmd === "connections_activate",
    );
    expect(switches.map(({ cmd }) => cmd)).toEqual([
      "gateway_connect",
      "gateway_disconnect",
      "connections_activate",
    ]);
    expect(switches[1]?.args).toEqual(switches[0]?.args);
    expect(app.book.active).toBe("b");
    expect(chat().failure).toBeNull();
  });

  it("keeps the queue on retry or cloud cancellation and drops it on cloud sign-in", async () => {
    let cancel = true;
    const app = fakeApp(async (cmd, args) => {
      if (cmd === "cloud_sign_in" && cancel)
        throw new Error("cancelled|Sign-in was cancelled in the browser.");
      if (cmd === "gateway_connect") await frame((args as { socketId: string }).socketId, ready);
      if (cmd === "gateway_send") await reply(args);
    });
    await act(async () => root.render(<Probe />));
    await waitFor(() => chat().phase === "onboarding", "the sign-in form");
    await act(async () => {
      await app.signIn("a");
      await chat().send("private", [], "queue");
      await chat().connectWith();
    });
    expect(chat().queue.map((item) => item.text)).toEqual(["private"]);
    const before = app.gatewayCalls();
    await act(async () => {
      await expect(chat().connectCloud(cloudUrl)).resolves.toBe("cancelled");
    });
    expect(app.gatewayCalls()).toEqual(before);
    expect(chat().status).toBe("open");
    expect(chat().queue.map((item) => item.text)).toEqual(["private"]);
    cancel = false;
    await act(async () => {
      await expect(chat().connectCloud(cloudUrl)).resolves.toBe("connected");
    });
    const dial = app.gatewayCalls().slice(before.length);
    expect(dial.filter((cmd) => cmd === "gateway_connect")).toHaveLength(1);
    expect(chat()).toMatchObject({
      phase: "chat",
      status: "open",
      serverUrl: cloudUrl,
      authMode: "oauth",
      username: "",
      sessionId: "b-live",
      failure: null,
      queue: [],
    });
  });

  it.each(["refused", "logout"])("does not report a cloud connection after %s", async (end) => {
    const app = fakeApp(async (cmd) => {
      if (cmd === "credentials_status" && end === "logout") await chat().logout();
      if (cmd === "gateway_connect") throw new Error("invalid_credentials|Sign in first");
    });
    await act(async () => root.render(<Probe />));
    await waitFor(() => chat().phase === "onboarding", "the sign-in form");
    const refused = { code: "invalid_credentials", detail: "Sign in first" };
    await act(async () => {
      await expect(chat().connectCloud(cloudUrl)).resolves.toEqual(
        end === "logout" ? "cancelled" : refused,
      );
    });
    expect(app.gatewayCalls()).toEqual([
      end === "logout" ? "gateway_disconnect" : "gateway_connect",
    ]);
    expect(chat().failure).toEqual(end === "logout" ? null : refused);
    expect(chat().phase).toBe("onboarding");
    expect(chat().status).toBe("closed");
  });

  it("disconnects the first native login when ready times out before the next identity", async () => {
    const closed = (id: string) => emit(`gateway://state/${id}`, "closed");
    let first = "";
    let second = "";
    const app = fakeApp(async (cmd, args) => {
      const { socketId } = args as { socketId: string };
      if (cmd === "gateway_connect") {
        if (app.book.active === "a") first = socketId;
        else {
          second = socketId;
          await closed(first);
          await frame(first, ready);
          await frame(second, ready);
        }
      }
      if (cmd !== "gateway_send") return;
      await reply(args);
    });
    await act(async () => root.render(<Probe />));
    await waitFor(() => chat().phase === "onboarding", "the sign-in form");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let dial!: Promise<unknown>;
      await act(async () => {
        dial = app.signIn("a");
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_999);
      });
      expect(app.gatewayCalls()).toEqual(["gateway_connect"]);
      expect(chat().status).toBe("connecting");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
        await expect(dial).resolves.toEqual({
          code: "network",
          detail: "timed out waiting for gateway.ready",
        });
      });
    } finally {
      vi.useRealTimers();
    }
    const atTimeout = app.gatewayCalls();
    await act(async () => {
      await frame(first, ready);
      await closed(first);
    });
    expect(chat().status).toBe("closed");
    expect(chat().phase).toBe("onboarding");
    expect(chat().failure?.detail).toBe("timed out waiting for gateway.ready");
    expect(app.gatewayCalls()).toEqual(atTimeout);
    await act(async () => {
      await app.signIn("b");
    });
    expect(chat().status).toBe("open");
    expect(chat().sessionId).toBe("b-live");
    const next = app.gatewayCalls().slice(atTimeout.length);
    expect(next.filter((cmd) => cmd !== "gateway_send")).toEqual(["gateway_connect"]);
    expect(atTimeout).toEqual(["gateway_connect", "gateway_disconnect"]);
    expect(first).toBeTruthy();
    expect(second).not.toBe(first);
    expect(app.calls.find(({ cmd }) => cmd === "gateway_disconnect")?.args).toEqual({
      socketId: first,
    });
    expect(app.calls.find(({ cmd }) => cmd === "gateway_send")?.args).toMatchObject({
      socketId: second,
    });
  });
});
