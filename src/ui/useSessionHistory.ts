import {
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  exportSessionText,
  loadProfileSessions,
  runSessionChange,
  type SessionChange,
  type StoredSession,
} from "../bots/history";
import { createdSessionId, storedView, type SessionSnapshot } from "../chat/session";
import type { TimelineItem } from "../chat/reduce";
import {
  enqueuePrompt,
  removeQueuedPrompt,
  shouldReleaseQueue,
  updateQueueText,
  type QueuedPrompt,
} from "../chat/queue";
import type { HermesClient } from "../protocol/client";
import { FeatureError } from "../protocol/failure";
import type { Surface } from "./useChat";

type HistoryRow = Pick<StoredSession, "id" | "title" | "botChat">;
export type StoredSelection = HistoryRow & { profile: string };
export type HistorySnapshot = SessionSnapshot & { stored_session_id?: string };

/** Pending text follows the stored record even if its live handle changes. */
export function useSessionQueue(
  sessionRef: RefObject<string | null>,
  sendingRef: RefObject<boolean>,
  sendQueued: (text: string, onSubmit: () => void) => Promise<boolean>,
) {
  const queues = useRef(new Map<string, QueuedPrompt[]>());
  const key = useRef("");
  const [queue, setQueue] = useState<QueuedPrompt[]>([]);
  const current = () => queues.current.get(key.current) ?? [];
  const save = (items: QueuedPrompt[]) => {
    if (items.length) queues.current.set(key.current, items);
    else queues.current.delete(key.current);
    setQueue(items);
  };
  return {
    queue,
    select(profile: string, storedId: string) {
      key.current = JSON.stringify([profile, storedId]);
      setQueue(current());
    },
    enqueue: (text: string) => save(enqueuePrompt(current(), text, crypto.randomUUID())),
    editQueue: (id: string, text: string) => save(updateQueueText(current(), id, text)),
    removeQueue: (id: string) => save(removeQueuedPrompt(current(), id)),
    release(wasStreaming = true, streaming = false) {
      if (!sessionRef.current || sendingRef.current) return;
      const items = current();
      if (!shouldReleaseQueue(wasStreaming, streaming, items.length)) return;
      const next = items[0]!;
      // Remove only at dispatch. A missing reply does not mean the gateway missed the request.
      void sendQueued(next.text, () => save(removeQueuedPrompt(current(), next.id)));
    },
    clear() {
      queues.current.clear();
      setQueue([]);
    },
  };
}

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
  applySnapshot: (snapshot: HistorySnapshot) => void;
  noteAction: (method: string, error: unknown) => void;
  openProfileChat: (client: HermesClient, name: string) => Promise<void>;
}

function selectHistory(deps: SessionHistoryDeps, row: HistoryRow) {
  if (deps.selectedRef.current?.id !== row.id) deps.setItems([]);
  const view = storedView(row);
  deps.setViewingStored(view.viewingStored);
  deps.setStoredTitle(view.title);
  deps.selectedRef.current = row.botChat ? null : { ...row, profile: deps.profileRef.current };
}

function requireSessionId(method: string, id?: string) {
  if (typeof id !== "string" || !id.trim())
    throw new FeatureError(method, new Error("no session id"));
  return id;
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
    setSessionId,
    setHistoryPending,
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
      selectHistory(deps, row);
      sessionRef.current = null;
      setSessionId(null);
      setHistoryPending(true);
      try {
        const snapshot = await client.request<HistorySnapshot>("session.resume", {
          profile: name,
          session_id: row.id,
        });
        if (switchGen.current !== generation) return;
        const id = requireSessionId("session.resume", snapshot.session_id);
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
      const generation = switchGen.current;
      const name = profileRef.current;
      const label = title.trim();
      const created = await client.request<HistorySnapshot>("session.create", {
        profile: name,
        title: label,
        source: "gui",
      });
      if (switchGen.current !== generation || surfaceRef.current !== "bot") return;
      const id = requireSessionId("session.create", createdSessionId(created));
      if (!created.session_id) return openStoredSession({ id, title: label, botChat: false });
      // A failed create must leave an outstanding resume free to finish.
      switchGen.current++;
      selectHistory(deps, { id: created.stored_session_id || id, title: label, botChat: false });
      sessionRef.current = id;
      setSessionId(id);
      applySnapshot(created);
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
