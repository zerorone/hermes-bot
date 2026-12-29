import { useCallback, useEffect, useRef, useState } from "react";
import { disconnectTauri, isTauri, openBrowserGateway, openTauriGateway } from "../bridge/link";
import { planRetry, radioOnline, sleepUnlessStopped } from "../bridge/retry";
import {
  classifyDialFailure,
  connectFailure,
  dialStatus,
  phaseAfterDialFailure,
  reconnectLoop,
  type AppPhase,
  type LinkStatus,
} from "../chat/connection";
import { activeConnection, purgeConnection, setActiveConnection } from "../connection-scope";
import {
  EMPTY_BOOK,
  activateConnection,
  clearReturnTo,
  disconnectConnection,
  loadConnections,
  removeConnection,
  returnTarget,
  setReturnTo,
  updateConnection,
  type ConnectionBook,
} from "../connections";
import { logRequestFailure } from "../debug";
import { saveLeftMarks, takeLeftMarks, type GatewayMarks } from "../gateway-news";
import {
  carriedPreviewSignIn,
  carryPreviewSignIn,
  chooseGateway,
  findGateway,
  gatewayColor,
  loadHostGateways,
  previewGateway,
  restartApp,
  type HostGateways,
} from "../gateways";
import { ProtocolError } from "../protocol/auth";
import type { HermesClient } from "../protocol/client";
import type { Failure } from "../protocol/failure";
import { setRelayRoute } from "../protocol/relay";
import { hostOf as hostOfUrl } from "./app-shared";

export interface Credentials {
  serverUrl: string;
  username: string;
  password: string;
}

/** What the link needs from the chat. Read at call time, so they may change on every render. */
export interface ConnectionDeps {
  /** A new client with the chat's event handlers for one signed-in identity. */
  createClient: () => HermesClient;
  /** Read what the chat shows once a socket is attached. */
  afterAttach: (client: HermesClient) => Promise<void>;
  /** A dropped or replaced socket invalidates its live session handle. */
  onLinkLost: () => void;
  /** A dial starts: reset what the chat shows as live. */
  onDial: () => void;
  /** Answer what must not stay waiting on a gateway that is being left. */
  beforeLeave: () => void;
  /** Drop what the chat holds of the gateway on sign-out. */
  onLogout: () => void;
  /** Boot step after the saved scope is read and before anything dials. */
  prepareBoot: (cancelled: () => boolean) => Promise<void>;
  noteAction: (method: string, error: unknown) => void;
}

function normalizeThrown(error: unknown): unknown {
  if (typeof error === "string") return new Error(error);
  if (error && typeof error === "object" && !(error instanceof Error) && "message" in error) {
    const message = (error as { message: unknown }).message;
    if (typeof message === "string") return new Error(message);
  }
  return error;
}

function changedIdentity(
  previous: Credentials | null,
  next: Credentials | undefined,
  cloud: boolean,
) {
  if (cloud) return true;
  if (!next) return false;
  return !previous || next.serverUrl !== previous.serverUrl || next.username !== previous.username;
}

async function readTauriStatus(): Promise<{
  server_url: string;
  username: string;
  has_password: boolean;
  auth?: string;
  has_session?: boolean;
  connection_id?: string;
  route?: string;
  name?: string;
  color?: string;
} | null> {
  if (!isTauri()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke("credentials_status");
}

/**
 * The link to the gateway: the client and its socket, sign-in, dialing and
 * redialing, the app phase, and the saved connections and host gateways it
 * can switch to. The chat's own state stays in useChat and comes in as deps.
 */
export function useConnection(deps: ConnectionDeps) {
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const clientRef = useRef<HermesClient | null>(null);
  const credentialsRef = useRef<Credentials | null>(null);
  const stoppedRef = useRef(false);
  const connectingRef = useRef(false);
  const reconnectRef = useRef<() => Promise<void>>(async () => undefined);
  const [phase, setPhase] = useState<AppPhase>("boot");
  const phaseRef = useRef<AppPhase>("boot");
  phaseRef.current = phase;
  const [status, setStatus] = useState<LinkStatus>("idle");
  const [failure, setFailure] = useState<Failure | null>(null);
  // Empty until the user types a gateway URL, or a saved login is loaded.
  // The example address is a placeholder in the form, not this value.
  const [serverUrl, setServerUrl] = useState("");
  const [username, setUsername] = useState("");
  const [authMode, setAuthMode] = useState<"password" | "oauth">("password");
  /** Gateway on the host this mount works with; empty is the host's own. */
  const [gatewayRoute, setGatewayRoute] = useState("");
  const [hostGateways, setHostGateways] = useState<HostGateways | null>(null);
  /** Marks of the gateway as it was left, until the first previews are compared. */
  const pendingNews = useRef<Partial<GatewayMarks> | null>(null);
  /** The latest mark of each bot chat and room, written down when leaving. */
  const liveMarks = useRef<GatewayMarks>({ bots: {}, rooms: {} });
  /**
   * Point everything kept per gateway at the saved connection and the host
   * gateway in use: browser REST URLs, avatar colors and local preferences.
   */
  const applyScope = (connection: string, route: string) => {
    setRelayRoute(route);
    setGatewayRoute(route);
    setActiveConnection(route ? `${connection || "preview"}@${route}` : connection);
    // Boot and a sign-in both set the scope; only the first finds the marks.
    const left = takeLeftMarks(activeConnection());
    if (left) pendingNews.current = { ...left };
  };
  const applySavedScope = async (connection: string) => {
    const status = await readTauriStatus();
    if (stoppedRef.current) return false;
    applyScope(status?.connection_id ?? connection, status?.route ?? "");
    return true;
  };
  /** Saved connections of the installed app (independent hosts). */
  const [connectionBook, setConnectionBook] = useState<ConnectionBook>(EMPTY_BOOK);
  /** The connection to go back to from the sign-in form, if any. */
  const [returnConnection, setReturnConnection] = useState("");
  const refreshConnections = useCallback(() => {
    void loadConnections()
      .then(setConnectionBook)
      .catch((error) => logRequestFailure("connections_list", error));
  }, []);

  const clearClient = useCallback(() => {
    // Replay cursors belong to one sign-in and survive a socket close.
    depsRef.current.onLogout();
    clientRef.current?.close();
    clientRef.current = null;
  }, []);

  // 注销先由 Rust 清凭据并取消握手，下一身份等待本次断开完成。
  const nativeId = useRef<string | undefined>(undefined);
  const nativeGateway = useRef<Promise<unknown>>(Promise.resolve());
  const runNative = useCallback(<T>(command: () => Promise<T>) => {
    const next = nativeGateway.current.then(command, command);
    nativeGateway.current = next;
    return next;
  }, []);

  const disconnect = useCallback(
    (switching = false) => {
      const id = nativeId.current;
      nativeId.current = undefined;
      const stop = () => disconnectTauri(id);
      // 切换不清凭据，须直接中止正在等待升级的原生任务。
      return switching && id ? stop() : runNative(stop);
    },
    [runNative],
  );

  const dial = useCallback(async () => {
    const credentials = credentialsRef.current;
    let socket;
    const id = isTauri() ? crypto.randomUUID() : undefined;
    if (id) {
      nativeId.current = id;
      socket = await runNative(() => openTauriGateway(id, () => nativeId.current === id));
    } else {
      if (!credentials) throw new ProtocolError("needs_login", "Sign in first.");
      const { serverUrl, username, password } = credentials;
      socket = await openBrowserGateway(serverUrl, username, password);
    }
    if (stoppedRef.current || (id && nativeId.current !== id)) {
      socket.close();
      return;
    }
    let client = clientRef.current;
    if (client) {
      depsRef.current.onLinkLost();
    } else {
      client = depsRef.current.createClient();
      client.onClose(() => {
        if (stoppedRef.current) return;
        depsRef.current.onLinkLost();
        // Keep the last visual. The gateway is gone, so the rows stay frozen
        // until the link returns instead of dropping to idle or a stuck timer.
        setStatus("reconnecting");
        void reconnectRef.current();
      });
      clientRef.current = client;
    }
    try {
      await client.attach(socket);
    } catch (error) {
      if (id && nativeId.current === id) {
        await disconnect().catch((cause) => logRequestFailure("gateway_disconnect", cause));
      }
      throw error;
    }
    if (stoppedRef.current) return;
    await depsRef.current.afterAttach(client);
    if (stoppedRef.current) return;
    client.assertAttached(socket);
    setStatus("open");
    setFailure(null);
    setPhase("chat");
  }, [runNative, disconnect]);

  const connectWith = useCallback(
    async (credentials?: Credentials, { nested = false } = {}): Promise<Failure | null> => {
      if (connectingRef.current && !nested) return null;
      connectingRef.current = true;
      stoppedRef.current = false;
      if (clientRef.current && changedIdentity(credentialsRef.current, credentials, nested)) {
        depsRef.current.beforeLeave();
        clearClient();
      }
      depsRef.current.onDial();
      if (credentials) {
        credentialsRef.current = credentials;
        setServerUrl(credentials.serverUrl);
        setUsername(credentials.username);
        setAuthMode("password");
      }
      setStatus(dialStatus);
      setFailure(null);
      try {
        if (isTauri() && credentials) {
          const { invoke } = await import("@tauri-apps/api/core");
          const connection = await invoke<string>("credentials_save", {
            serverUrl: credentials.serverUrl,
            username: credentials.username,
            password: credentials.password,
          });
          if (!(await applySavedScope(connection))) return null;
        }
        await dial();
        return null;
      } catch (error) {
        if (stoppedRef.current) return null;
        logRequestFailure("connect", error);
        const outcome = classifyDialFailure(error, "connect");
        if (outcome.kind === "feature") {
          depsRef.current.noteAction(outcome.method, error);
          setStatus("open");
          setPhase("chat");
          setFailure(null);
          return outcome.failure;
        }
        setFailure(outcome.failure);
        setStatus("closed");
        setPhase((current) => phaseAfterDialFailure(current, outcome.auth));
        return outcome.failure;
      } finally {
        if (!nested) connectingRef.current = false;
      }
    },
    [dial, clearClient],
  );

  const connectCloud = useCallback(
    async (serverUrl: string): Promise<"connected" | "cancelled" | Failure> => {
      if (!isTauri()) {
        const failure = { code: "cloud_desktop", detail: "" };
        setFailure(failure);
        setStatus("closed");
        setPhase("onboarding");
        return failure;
      }
      if (connectingRef.current) {
        return { code: "oauth", detail: "Sign-in is already running." };
      }
      connectingRef.current = true;
      stoppedRef.current = false;
      const wasChat = phaseRef.current === "chat";
      setStatus(wasChat ? "reconnecting" : "connecting");
      setFailure(null);
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const saved = await invoke<{ server_url: string; connection_id: string }>("cloud_sign_in", {
          serverUrl,
        });
        if (!(await applySavedScope(saved.connection_id))) return "cancelled";
        credentialsRef.current = null;
        setAuthMode("oauth");
        setServerUrl(saved.server_url);
        setUsername("");
        return (await connectWith(undefined, { nested: true })) ?? "connected";
      } catch (error) {
        if (stoppedRef.current) return "cancelled";
        const failure = connectFailure(normalizeThrown(error));
        if (failure.code === "cancelled") {
          setFailure(null);
          setStatus(wasChat ? "open" : "closed");
          return "cancelled";
        }
        if (wasChat) {
          setStatus("open");
          return failure;
        }
        setFailure(failure);
        setStatus("closed");
        setPhase("onboarding");
        return failure;
      } finally {
        connectingRef.current = false;
      }
    },
    [connectWith],
  );

  const reconnect = useCallback(async () => {
    if (stoppedRef.current || connectingRef.current) return;
    connectingRef.current = true;
    try {
      const end = await reconnectLoop({
        dial,
        stopped: () => stoppedRef.current,
        // A phone drops the link in a lift, a tunnel, a train. Wait with
        // backoff and jitter instead of dialing without pause, and stay off the
        // radio entirely while it reports no network: `online` will wake the
        // visibility handler and dial for real.
        wait: (attempt) =>
          sleepUnlessStopped(planRetry(attempt, radioOnline()).delayMs, () => stoppedRef.current),
        onError: (error) => logRequestFailure("reconnect", error),
        onRetry: (failure) => {
          if (stoppedRef.current) return;
          setFailure(failure);
          setStatus("reconnecting");
        },
      });
      if (end.kind === "feature") {
        depsRef.current.noteAction(end.method, end.error);
        setStatus("open");
        setPhase("chat");
        setFailure(null);
      } else if (end.kind === "auth") {
        setFailure(end.failure);
        setPhase("onboarding");
        setStatus("closed");
      }
    } finally {
      connectingRef.current = false;
    }
  }, [dial]);

  reconnectRef.current = reconnect;

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const saved = await readTauriStatus();
      if (cancelled) return;
      applyScope(saved?.connection_id ?? "", isTauri() ? (saved?.route ?? "") : previewGateway());
      if (saved?.server_url) setServerUrl(saved.server_url);
      if (saved?.username) setUsername(saved.username);
      if (saved?.auth === "oauth") setAuthMode("oauth");
      await depsRef.current.prepareBoot(() => cancelled);
      if (cancelled) return;
      refreshConnections();
      const back = returnTarget();
      if (back.id && back.id !== saved?.connection_id) setReturnConnection(back.id);
      else if (back.blankForm && back.id) setReturnConnection(back.id);
      if (back.blankForm) {
        // "New connection": start from an empty form, the active one untouched.
        setServerUrl("");
        setUsername("");
        setAuthMode("password");
        setPhase("onboarding");
        return;
      }
      const carried = isTauri() ? null : carriedPreviewSignIn();
      if (carried) {
        setServerUrl(carried.serverUrl);
        setUsername(carried.username);
        await connectWith(carried);
      } else if (saved?.has_session ?? saved?.has_password) {
        await connectWith();
      } else {
        setPhase("onboarding");
      }
    })();
    return () => {
      cancelled = true;
    };
    // Boot once. connectWith identity changes must not loop the effect.
  }, []);

  // Once a gateway opens, the way back is no longer needed, and the list may
  // hold a connection that was just made.
  useEffect(() => {
    if (status !== "open") return;
    clearReturnTo();
    setReturnConnection("");
    refreshConnections();
  }, [status, refreshConnections]);

  // The host's gateway list, read once the socket is up, or when another
  // gateway of the host failed to open, to name it and offer the way back.
  const listWanted = status === "open" || (status === "closed" && gatewayRoute !== "");
  useEffect(() => {
    if (!listWanted) return;
    let cancelled = false;
    void loadHostGateways(serverUrl, hostOfUrl(serverUrl))
      .then((list) => {
        if (!cancelled) setHostGateways(list);
      })
      .catch((error) => logRequestFailure("gateway-connections", error));
    return () => {
      cancelled = true;
    };
  }, [listWanted, serverUrl]);

  /**
   * Leave this gateway and start the app over on another one of the host.
   * An open vault or secret window is declined so the gateway is not left
   * waiting; a reply in progress goes on on the gateway.
   */
  /** Close everything on this gateway before the app starts over elsewhere. */
  const leaveGateway = useCallback(() => {
    depsRef.current.beforeLeave();
    stoppedRef.current = true;
    saveLeftMarks(activeConnection(), liveMarks.current);
    if (!isTauri()) carryPreviewSignIn(credentialsRef.current);
    clientRef.current?.close();
    return disconnect(true);
  }, [disconnect]);

  const switchGateway = useCallback(
    async (id: string) => {
      try {
        await leaveGateway();
        await chooseGateway(id);
      } finally {
        // On failure the app starts over on the gateway that is still chosen.
        restartApp();
      }
    },
    [leaveGateway],
  );

  /**
   * Start the app over on another saved connection: another host, with its
   * own sign-in. A connection without its secret opens the sign-in form,
   * with a way back to this one.
   */
  const switchConnection = useCallback(
    async (id: string) => {
      const from = activeConnection().split("@")[0];
      try {
        await leaveGateway();
        await activateConnection(id);
        setReturnTo(from);
      } finally {
        restartApp();
      }
    },
    [leaveGateway],
  );

  /** Open an empty sign-in form for another host; the active one stays saved. */
  const startNewConnection = useCallback(async () => {
    const from = activeConnection().split("@")[0];
    try {
      await leaveGateway();
    } finally {
      setReturnTo(from, { blankForm: true });
      restartApp();
    }
  }, [leaveGateway]);

  /** Leave the sign-in form for the connection the user came from. */
  const backToConnection = useCallback(async () => {
    const target = returnConnection;
    clearReturnTo();
    if (!target) return;
    try {
      await activateConnection(target);
    } finally {
      restartApp();
    }
  }, [returnConnection]);

  /** Rename a saved connection or change its color. */
  const editConnection = useCallback(
    async (id: string, name: string, color: string) => {
      await updateConnection(id, name, color);
      refreshConnections();
    },
    [refreshConnections],
  );

  /** Forget another connection's secret; it stays in the list. */
  const disconnectOther = useCallback(
    async (id: string) => {
      await disconnectConnection(id);
      refreshConnections();
    },
    [refreshConnections],
  );

  /** Remove another connection, its secret and what this device kept for it. */
  const forgetConnection = useCallback(
    async (id: string) => {
      await removeConnection(id);
      purgeConnection(id);
      refreshConnections();
    },
    [refreshConnections],
  );

  const logout = useCallback(async () => {
    stoppedRef.current = true;
    credentialsRef.current = null;
    carryPreviewSignIn(null);
    setStatus("closed");
    setPhase("onboarding");
    clearClient();
    if (isTauri()) {
      await Promise.all([
        import("@tauri-apps/api/core").then(({ invoke }) => invoke("credentials_clear")),
        disconnect(),
      ]);
      refreshConnections();
    }
  }, [clearClient, refreshConnections, disconnect]);

  return {
    clientRef,
    credentialsRef,
    stoppedRef,
    pendingNews,
    liveMarks,
    phase,
    status,
    failure,
    serverUrl,
    setServerUrl,
    username,
    setUsername,
    authMode,
    connectWith,
    connectCloud,
    reconnect,
    logout,
    gatewayRoute,
    hostGateways,
    activeGateway: hostGateways ? findGateway(hostGateways, gatewayRoute) : null,
    gatewayColor: gatewayColor(gatewayRoute, hostGateways?.others ?? []),
    switchGateway,
    connectionBook,
    returnConnection:
      connectionBook.connections.find((item) => item.id === returnConnection) ?? null,
    switchConnection,
    startNewConnection,
    backToConnection,
    refreshConnections,
    editConnection,
    disconnectOther,
    forgetConnection,
  };
}
