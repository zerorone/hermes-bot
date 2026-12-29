/**
 * @vitest-environment happy-dom
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

/** The installed app, with two saved hosts and none signed in. */
function fakeApp(gateway?: (cmd: string, args: unknown) => Promise<void>) {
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
  const invoke = (cmd: string, args: unknown) => {
    calls.push({ cmd, args });
    const active = book.connections.find((item) => item.id === book.active)!;
    switch (cmd) {
      case "gateway_connect":
      case "gateway_disconnect":
      case "gateway_send":
        return gateway?.(cmd, args);
      case "credentials_save": {
        const { serverUrl, username } = args as { serverUrl: string; username: string };
        book.active = book.connections.find(
          (item) => item.server_url === serverUrl && item.username === username,
        )!.id;
        return book.active;
      }
      case "credentials_status":
        return {
          server_url: active.server_url,
          username: active.username,
          has_password: false,
          auth: "password",
          has_session: false,
          connection_id: active.id,
          route: "",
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
  return { calls, book, gatewayCalls };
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

  it.each(["opens", "fails"])("cleans up a native handshake that %s after logout", async (end) => {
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
      dial = chat().connectWith();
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
      await Promise.all([dial, logout]);
    });
    expect(app.gatewayCalls()).toEqual(["gateway_connect", "gateway_disconnect"]);
    expect(chat().phase).toBe("onboarding");
    expect(chat().status).toBe("closed");
  });

  it("finishes the old disconnect before dialing another identity", async () => {
    let finish!: () => void;
    const app = fakeApp(async (cmd) => {
      if (cmd === "gateway_connect") throw new Error("invalid_credentials|Sign in first");
      await new Promise<void>((resolve) => {
        finish = resolve;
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
      login = chat().connectWith({ serverUrl: "https://x.example", username: "bob", password: "" });
    });
    expect(app.calls.map(({ cmd }) => cmd)).toContain("credentials_save");
    expect(app.gatewayCalls()).toEqual(["gateway_disconnect"]);
    await act(async () => {
      finish();
      await Promise.all([logout, login]);
    });
    expect(app.gatewayCalls()).toEqual(["gateway_disconnect", "gateway_connect"]);
    expect(chat().failure?.code).toBe("invalid_credentials");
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
      dial = chat().connectWith();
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

  it("disconnects the first native login when ready times out before the next identity", async () => {
    const frame = (id: string, data: unknown) =>
      emit(`gateway://frame/${id}`, JSON.stringify(data));
    const closed = (id: string) => emit(`gateway://state/${id}`, "closed");
    let first = "";
    let second = "";
    const ready = { jsonrpc: "2.0", method: "event", params: { type: "gateway.ready" } };
    const replies: Record<string, unknown> = {
      "client.capabilities": {},
      "profiles.list": { profiles: [] },
      "session.list": { sessions: [{ title: "Bot Chat", session_id: "b-stored" }] },
      "session.resume": { session_id: "b-live", messages: [] },
      "groups.capabilities": { methods: [] },
    };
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
      const { id, method } = JSON.parse((args as { frame: string }).frame) as RpcRequest;
      await frame(socketId, { jsonrpc: "2.0", id, result: replies[method] });
    });
    await act(async () => root.render(<Probe />));
    await waitFor(() => chat().phase === "onboarding", "the sign-in form");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let dial!: Promise<unknown>;
      await act(async () => {
        dial = chat().connectWith();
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
      await chat().connectWith({ serverUrl: "https://x.example", username: "bob", password: "" });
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
