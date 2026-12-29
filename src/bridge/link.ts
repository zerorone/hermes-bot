import {
  gatewayWebSocketUrl,
  mintGatewayTicket,
  mintRelayTicket,
  passwordLogin,
  patchProfileName,
  websocketProtocols,
  ProtocolError,
  type CookieJar,
  type ProfileRenameResult,
} from "../protocol/auth";
import type { FrameHandlers, FrameSocket } from "../protocol/socket";
import { openBrowserSocket } from "../protocol/socket";
import { apiBase, relayRoute } from "../protocol/relay";
import { GATEWAY_PROTOCOL } from "../config";
import { RpcError } from "../protocol/frames";

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

interface BrowserSession {
  baseUrl: string;
  jar: CookieJar;
  signal: AbortSignal;
}

let browser: { controller: AbortController; session?: BrowserSession } | null = null;

export function forgetBrowserSession(): void {
  const previous = browser;
  browser = null;
  previous?.controller.abort();
}

function signedIn(): BrowserSession {
  if (!browser?.session) throw new ProtocolError("unauthorized", "Sign in first.");
  return browser.session;
}

function checkActive(signal: AbortSignal): void {
  if (signal.aborted) throw new ProtocolError("cancelled", "Gateway connection cancelled");
}

function sessionFetch(signal: AbortSignal) {
  return (input: string, init?: RequestInit) => fetch(input, { ...init, signal });
}

function browserTicket({ baseUrl, jar, signal }: BrowserSession, route: string) {
  const mint = route ? mintRelayTicket : mintGatewayTicket;
  return mint(baseUrl, jar, sessionFetch(signal));
}

function dialBrowser({ baseUrl, signal }: BrowserSession, route: string, ticket: string) {
  // 取消时响应体可能已读完，拨号前仍须核对归属。
  checkActive(signal);
  if (route) {
    const url = new URL(gatewayWebSocketUrl(apiBase(baseUrl, route)));
    url.searchParams.set("relay_ticket", ticket);
    return openBrowserSocket(url.toString(), [GATEWAY_PROTOCOL]);
  }
  return openBrowserSocket(gatewayWebSocketUrl(baseUrl), websocketProtocols(ticket));
}

export async function openBrowserGateway(
  baseUrl: string,
  username: string,
  password: string,
): Promise<FrameSocket> {
  forgetBrowserSession();
  const controller = new AbortController();
  browser = { controller };
  const { signal } = controller;
  const route = relayRoute();
  try {
    const jar = await passwordLogin(baseUrl, username, password, sessionFetch(signal));
    checkActive(signal);
    const session = { baseUrl, jar, signal };
    const { ticket } = await browserTicket(session, route);
    const socket = dialBrowser(session, route, ticket);
    browser.session = session;
    return socket;
  } catch (error) {
    checkActive(signal);
    throw error;
  }
}

export async function renameProfileOnServer(
  name: string,
  newName: string,
): Promise<ProfileRenameResult> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    try {
      const body = await invoke<{ name?: string; display_name?: string }>("profile_rename", {
        name,
        newName,
      });
      return {
        name: typeof body?.name === "string" && body.name ? body.name : name,
        display_name: typeof body?.display_name === "string" ? body.display_name : undefined,
      };
    } catch (error) {
      const message =
        typeof error === "string"
          ? error
          : error instanceof Error
            ? error.message
            : "Rename failed";
      throw new ProtocolError("http", message);
    }
  }
  const { baseUrl, jar, signal } = signedIn();
  try {
    const result = await patchProfileName(
      apiBase(baseUrl),
      jar,
      name,
      newName,
      sessionFetch(signal),
    );
    checkActive(signal);
    return result;
  } catch (error) {
    checkActive(signal);
    throw error;
  }
}

/**
 * Rust owns the cookie jar and the socket. This adapter only carries JSON-RPC
 * text. `close` drops the listeners; it does not tear down a newer Rust socket.
 */
export async function openTauriGateway(
  socketId: string,
  current: () => boolean,
): Promise<FrameSocket> {
  const { invoke } = await import("@tauri-apps/api/core");
  const { listen } = await import("@tauri-apps/api/event");
  const buffer: string[] = [];
  let closed = false;
  // 订阅前先收帧，主动释放后不再转发迟到的 IPC 回调。
  let handlers: FrameHandlers | null = {
    onFrame: (text) => buffer.push(text),
    onClose: () => {
      closed = true;
    },
  };
  const lost = () => handlers?.onClose({ code: 1006 });
  const unframe = await listen<string>(`gateway://frame/${socketId}`, ({ payload }) =>
    handlers?.onFrame(payload),
  );
  let unstate: (() => void) | undefined;
  const close = () => {
    if (!handlers) return;
    handlers = null;
    unframe();
    unstate?.();
  };
  try {
    unstate = await listen<string>(`gateway://state/${socketId}`, ({ payload }) => {
      if (payload === "closed" || payload.startsWith("error")) lost();
    });
    if (!current()) throw new ProtocolError("cancelled", "Gateway connection cancelled");
    await invoke("gateway_connect", { socketId });
  } catch (error) {
    close();
    throw error;
  }
  return {
    send(frame) {
      void invoke("gateway_send", { socketId, frame }).catch(lost);
    },
    close,
    subscribe(next) {
      if (!handlers) return;
      handlers = next;
      for (const text of buffer.splice(0)) next.onFrame(text);
      if (closed) lost();
    },
  };
}

export async function disconnectTauri(socketId?: string): Promise<void> {
  if (!isTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("gateway_disconnect", { socketId });
}

/**
 * One call on another gateway of the signed-in host, on a socket of its own
 * that closes with the answer. The app's own socket stays on its gateway: a
 * room on this one can seat a bot of that one without switching. `route` is
 * the host's id for that gateway; empty is the host's own.
 */
export async function sideCall<T = unknown>(
  route: string,
  method: string,
  params: Record<string, unknown>,
): Promise<T> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    try {
      return await invoke<T>("gateway_side_call", { route, method, params });
    } catch (error) {
      throw sideError(error);
    }
  }
  const session = signedIn();
  const { signal } = session;
  const { HermesClient } = await import("../protocol/client");
  const client = new HermesClient(30000);
  const close = () => client.close();
  try {
    checkActive(signal);
    const { ticket } = await browserTicket(session, route);
    const socket = dialBrowser(session, route, ticket);
    signal.addEventListener("abort", close);
    await client.attach(socket);
    checkActive(signal);
    return await client.request<T>(method, params);
  } catch (error) {
    checkActive(signal);
    throw error;
  } finally {
    signal.removeEventListener("abort", close);
    client.close();
  }
}

/** Rust answers `rpc|<code>|<message>` for a refused call; the page reads it as an RPC error. */
export function sideError(error: unknown): Error {
  const text = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  const match = /^rpc\|(-?\d+)\|([\s\S]*)$/.exec(text);
  if (match) return new RpcError({ code: Number(match[1]), message: match[2] });
  return error instanceof Error ? error : new Error(text || "The other gateway did not answer");
}
