import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react";
import {
  exportSessionText,
  loadProfileSessions,
  runSessionChange,
  type SessionChange,
  type StoredSession,
} from "../bots/history";
import { createdSessionId, storedView, type SessionSnapshot } from "../chat/session";
import type { TimelineItem } from "../chat/reduce";
import type { HermesClient } from "../protocol/client";
import { FeatureError } from "../protocol/failure";
import type { Surface } from "./useChat";

type HistoryRow = Pick<StoredSession, "id" | "title" | "botChat">;
export type StoredSelection = HistoryRow & { profile: string };

export interface SessionHistoryDeps {
  clientRef: RefObject<HermesClient | null>;
  profileRef: RefObject<string>;
  surfaceRef: RefObject<Surface>;
  sessionRef: RefObject<string | null>;
  selectedRef: RefObject<StoredSelection | null>;
  switchGen: RefObject<number>;
  gatewayBase: () => string;
  setItems: Dispatch<SetStateAction<TimelineItem[]>>;
  setSessionId: Dispatch<SetStateAction<string | null>>;
  setHistoryPending: Dispatch<SetStateAction<boolean>>;
  setViewingStored: Dispatch<SetStateAction<boolean>>;
  setStoredTitle: Dispatch<SetStateAction<string>>;
  setChatLookupFailed: Dispatch<SetStateAction<boolean>>;
  setActionError: Dispatch<SetStateAction<string>>;
  applySnapshot: (snapshot: SessionSnapshot) => void;
  noteAction: (method: string, error: unknown) => void;
  openProfileChat: (client: HermesClient, name: string) => Promise<void>;
}

/**
 * A bot's stored conversations: list, rename, pin, export, open one, start a
 * new one, and return to the bot's own chat.
 */
export function useSessionHistory(deps: SessionHistoryDeps) {
  const {
    clientRef,
    profileRef,
    surfaceRef,
    sessionRef,
    selectedRef,
    switchGen,
    gatewayBase,
    setItems,
    setSessionId,
    setHistoryPending,
    setViewingStored,
    setStoredTitle,
    setChatLookupFailed,
    setActionError,
    applySnapshot,
    noteAction,
    openProfileChat,
  } = deps;

  const backToBotChat = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    try {
      await openProfileChat(client, profileRef.current);
    } catch (error) {
      noteAction("session.list", error);
    }
  }, [noteAction, openProfileChat]);

  const loadHistory = useCallback(
    async (query: string, profile?: string) => {
      return loadProfileSessions(
        clientRef.current,
        gatewayBase(),
        profile ?? profileRef.current,
        query,
      );
    },
    [gatewayBase],
  );

  const changeSession = useCallback(
    async (sessionId: string, change: SessionChange) => {
      const client = clientRef.current;
      if (!client) return;
      await runSessionChange(client, profileRef.current, sessionId, change, gatewayBase());
    },
    [gatewayBase],
  );

  const exportSession = useCallback(
    async (sessionId: string) => {
      return exportSessionText(gatewayBase(), profileRef.current, sessionId);
    },
    [gatewayBase],
  );

  const openStoredSession = useCallback(
    async (row: HistoryRow) => {
      const client = clientRef.current;
      if (!client || surfaceRef.current !== "bot") return;
      const generation = ++switchGen.current;
      const name = profileRef.current;
      if (selectedRef.current?.id !== row.id) setItems([]);
      const view = storedView(row);
      setViewingStored(view.viewingStored);
      setStoredTitle(view.title);
      selectedRef.current = row.botChat ? null : { ...row, profile: name };
      sessionRef.current = null;
      setSessionId(null);
      setHistoryPending(true);
      try {
        const snapshot = await client.request<SessionSnapshot>("session.resume", {
          profile: name,
          session_id: row.id,
        });
        if (switchGen.current !== generation) return;
        const id = snapshot.session_id;
        if (typeof id !== "string" || !id.trim())
          throw new FeatureError("session.resume", new Error("no session id"));
        sessionRef.current = id;
        setSessionId(id);
        applySnapshot(snapshot);
        setHistoryPending(false);
        setChatLookupFailed(false);
        setActionError("");
      } catch (error) {
        if (switchGen.current !== generation) return;
        setChatLookupFailed(true);
        setHistoryPending(false);
        noteAction("session.resume", error);
      }
    },
    [applySnapshot, noteAction],
  );

  const startConversation = useCallback(
    async (title: string) => {
      const client = clientRef.current;
      if (!client) throw new Error("offline");
      const generation = ++switchGen.current;
      const name = profileRef.current;
      const label = title.trim();
      const created = await client.request<SessionSnapshot & { stored_session_id?: string }>(
        "session.create",
        {
          profile: name,
          title: label,
          source: "gui",
        },
      );
      if (switchGen.current !== generation || surfaceRef.current !== "bot") return;
      const id = createdSessionId(created);
      if (!id) throw new FeatureError("session.create", new Error("no session id"));
      if (!created.session_id) return openStoredSession({ id, title: label, botChat: false });
      sessionRef.current = id;
      setSessionId(id);
      selectedRef.current = {
        id: created.stored_session_id || id,
        title: label,
        botChat: false,
        profile: name,
      };
      applySnapshot(created);
      setViewingStored(true);
      setStoredTitle(label);
      setHistoryPending(false);
      setChatLookupFailed(false);
      setActionError("");
    },
    [applySnapshot, openStoredSession],
  );

  const retryChat = useCallback(async () => {
    const selected = selectedRef.current;
    if (selected?.profile === profileRef.current) return openStoredSession(selected);
    await backToBotChat();
  }, [backToBotChat, openStoredSession]);

  return {
    retryChat,
    loadHistory,
    changeSession,
    exportSession,
    openStoredSession,
    startConversation,
    backToBotChat,
  };
}
