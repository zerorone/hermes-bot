import { useCallback, useEffect, useRef, useState } from "react";
import {
  disconnectTauri,
  forgetBrowserSession,
  isTauri,
  openBrowserGateway,
  openTauriGateway,
} from "../bridge/link";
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

const LOGOUT_FAILURE: Failure = { code: "logout", detail: "" };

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

interface Attempt {
  lost: boolean;
  cancelCloud?: () => Promise<void>;
  stopped: () => boolean;
  finish: () => void;
}

function useDialOwner() {
  const owner = useRef<Attempt | null>(null);
  const begin = useCallback(() => {
    if (owner.current) return null;
    const attempt: Attempt = {
      lost: false,
      stopped: () => owner.current !== attempt,
      finish: () => {
        if (owner.current === attempt) owner.current = null;
      },
    };
    owner.current = attempt;
    return attempt;
  }, []);
  return { owner, begin };
}

async function readTauriStatus(): Promise<{
  server_url: string;
  username: string;
  has_password: boolean;
  auth?: string;
  has_session?: boolean;
  connection_id: string;
  route: string;
  name?: string;
  color?: string;
}> {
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
  const { owner, begin } = useDialOwner();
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

  const resetIdentity = useCallback(() => {
    if (!clientRef.current) return;
    depsRef.current.beforeLeave();
    clearClient();
  }, [clearClient]);

  const applySavedScope = async (attempt: Attempt, cloud = false) => {
    const saved = await readTauriStatus();
    if (attempt.stopped()) return false;
    const previous = activeConnection();
    applyScope(saved.connection_id, saved.route);
    if (cloud || previous !== activeConnection()) resetIdentity();
    return true;
  };

  // 注销先由 Rust 清凭据并取消握手，下一身份等待本次断开完成。
  const clearing = useRef<Promise<unknown> | null>(null);
  const logoutFailed = useRef(false);
  const leaving = () => clearing.current !== null || logoutFailed.current;
  const beginSignIn = (attempt: Attempt) => {
    if (attempt.stopped() || logoutFailed.current) return false;
    // 清除已成功，旧断开仍由 runNative 排在新拨号前，其结果不属于新登录。
    clearing.current = null;
    stoppedRef.current = false;
    return true;
  };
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

  const dial = useCallback(
    async (attempt: Attempt) => {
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
      if (attempt.stopped()) {
        socket.close();
        return;
      }
      let client = clientRef.current;
      if (client) {
        depsRef.current.onLinkLost();
      } else {
        client = depsRef.current.createClient();
        client.onClose(() => {
          if (clientRef.current !== client || stoppedRef.current) return;
          if (owner.current) owner.current.lost = true;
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
      if (attempt.stopped()) return;
      await depsRef.current.afterAttach(client);
      if (attempt.stopped()) return;
      client.assertAttached(socket);
      setStatus("open");
      setFailure(null);
      setPhase("chat");
    },
    [runNative, disconnect, owner],
  );

  const connect = useCallback(
    async (attempt: Attempt, credentials?: Credentials): Promise<Failure | null> => {
      depsRef.current.onDial();
      setStatus(dialStatus);
      setFailure(null);
      try {
        if (credentials) {
          const { serverUrl, username, password } = credentials;
          if (isTauri()) {
            const { invoke } = await import("@tauri-apps/api/core");
            if (attempt.stopped()) return null;
            await invoke<string>("credentials_save", { serverUrl, username, password });
            if (!(await applySavedScope(attempt))) return null;
          } else {
            const previous = credentialsRef.current;
            if (previous?.serverUrl !== serverUrl || previous.username !== username)
              resetIdentity();
          }
          credentialsRef.current = credentials;
          setServerUrl(serverUrl);
          setUsername(username);
          setAuthMode("password");
        }
        await dial(attempt);
        return null;
      } catch (error) {
        if (attempt.stopped()) return null;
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
      }
    },
    [dial, resetIdentity],
  );

  const connectWith = useCallback(
    async (credentials?: Credentials) => {
      const attempt = begin();
      if (!attempt) return null;
      try {
        if (clearing.current) await clearing.current;
        if (!beginSignIn(attempt)) return attempt.stopped() ? null : LOGOUT_FAILURE;
        return await connect(attempt, credentials);
      } finally {
        attempt.finish();
      }
    },
    [begin, connect],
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
      const attempt = begin();
      if (!attempt) {
        return { code: "oauth", detail: "Sign-in is already running." };
      }
      const wasChat = phaseRef.current === "chat";
      try {
        if (clearing.current) await clearing.current;
        if (!beginSignIn(attempt)) return attempt.stopped() ? "cancelled" : LOGOUT_FAILURE;
        setStatus(wasChat ? "reconnecting" : "connecting");
        setFailure(null);
        const { invoke } = await import("@tauri-apps/api/core");
        if (attempt.stopped()) return "cancelled";
        const loginId = crypto.randomUUID();
        attempt.cancelCloud = () => invoke<void>("cancel_cloud_login", { loginId });
        await invoke("begin_cloud_login", { loginId });
        if (attempt.stopped()) return "cancelled";
        const saved = await invoke<{ server_url: string; connection_id: string }>("cloud_sign_in", {
          serverUrl,
          loginId,
        });
        delete attempt.cancelCloud;
        if (!(await applySavedScope(attempt, true))) return "cancelled";
        credentialsRef.current = null;
        setAuthMode("oauth");
        setServerUrl(saved.server_url);
        setUsername("");
        const failure = await connect(attempt);
        return attempt.stopped() ? "cancelled" : (failure ?? "connected");
      } catch (error) {
        if (attempt.stopped()) return "cancelled";
        const failure = connectFailure(normalizeThrown(error));
        if (!wasChat || !attempt.lost) setStatus(wasChat ? "open" : "closed");
        if (failure.code === "cancelled") return "cancelled";
        if (!wasChat) {
          setFailure(failure);
          setPhase("onboarding");
        }
        return failure;
      } finally {
        await attempt
          .cancelCloud?.()
          .catch((error) => logRequestFailure("cancel_cloud_login", error));
        const retry = wasChat && attempt.cancelCloud && attempt.lost && !attempt.stopped();
        attempt.finish();
        if (retry) void reconnectRef.current();
      }
    },
    [begin, connect],
  );

  const reconnect = useCallback(async () => {
    if (stoppedRef.current) return;
    const attempt = begin();
    if (!attempt) return;
    try {
      const end = await reconnectLoop({
        dial: () => dial(attempt),
        stopped: attempt.stopped,
        wait: (index) =>
          sleepUnlessStopped(planRetry(index, radioOnline()).delayMs, attempt.stopped),
        onError: (error) => logRequestFailure("reconnect", error),
        onRetry: (failure) => {
          if (attempt.stopped()) return;
          setFailure(failure);
          setStatus("reconnecting");
        },
      });
      if (attempt.stopped()) return;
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
      attempt.finish();
    }
  }, [begin, dial]);

  reconnectRef.current = reconnect;

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const saved = isTauri()
        ? await readTauriStatus().catch(() => {
            if (!cancelled) setFailure({ code: "locked", detail: "" });
            return null;
          })
        : null;
      if (cancelled) return;
      applyScope(saved?.connection_id ?? "", saved?.route ?? previewGateway());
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
      const attempt = owner.current;
      if (!isTauri()) {
        stoppedRef.current = true;
        attempt?.finish();
        forgetBrowserSession();
        clientRef.current?.close();
        clientRef.current = null;
      }
      if (attempt?.cancelCloud) {
        attempt.finish();
        void attempt.cancelCloud().catch((error) => logRequestFailure("cancel_cloud_login", error));
      }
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
    const cancelCloud = owner.current?.cancelCloud;
    owner.current = null;
    saveLeftMarks(activeConnection(), liveMarks.current);
    if (!isTauri()) {
      forgetBrowserSession();
      carryPreviewSignIn(credentialsRef.current);
    }
    clientRef.current?.close();
    return Promise.all([cancelCloud?.(), disconnect(true)]);
  }, [disconnect, owner]);

  const switchGateway = useCallback(
    async (id: string) => {
      if (leaving()) return;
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
      if (leaving()) return;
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
    if (leaving()) return;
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
    if (leaving()) return;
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
    if (clearing.current) return;
    stoppedRef.current = true;
    owner.current = null;
    credentialsRef.current = null;
    if (!isTauri()) forgetBrowserSession();
    carryPreviewSignIn(null);
    setStatus("closed");
    setPhase("onboarding");
    if (!logoutFailed.current) {
      setFailure(null);
      clearClient();
    }
    if (isTauri()) {
      logoutFailed.current = false;
      const refused = () => {
        if (clearing.current !== clear) return;
        logoutFailed.current = true;
        setFailure(LOGOUT_FAILURE);
      };
      const clear = import("@tauri-apps/api/core")
        .then(({ invoke }) => invoke("credentials_clear"))
        .catch(refused);
      clearing.current = clear;
      await Promise.all([clear, disconnect().catch(refused)]);
      if (clearing.current !== clear) return;
      clearing.current = null;
      if (!logoutFailed.current) setFailure(null);
      refreshConnections();
    }
  }, [clearClient, refreshConnections, disconnect, owner]);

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
