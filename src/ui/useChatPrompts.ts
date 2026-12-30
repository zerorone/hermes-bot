import { useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { addWaiting, removeWaiting, type Waiting } from "../chat/attention";
import {
  expirePrompt,
  mergePrompts,
  rememberPrompt,
  settlePrompt,
  upsertPrompt,
  type ShownPrompt,
} from "../chat/clarify";
import { afterRequest, reduceIndicator, type IndicatorHold } from "../chat/indicator";
import { declinedValue, isVaultRequest, VAULT_ENTRY } from "../chat/native";
import { applyRequest, clearRequest } from "../chat/status";
import type { HermesClient } from "../protocol/client";
import type { ServerRequest } from "../protocol/frames";

export function useChatPrompts(
  client: RefObject<HermesClient | null>,
  session: RefObject<string | null>,
  room: RefObject<string | null>,
  setIndicator: Dispatch<SetStateAction<IndicatorHold>>,
) {
  const [prompts, render] = useState<ShownPrompt[]>([]);
  const [waiting, setWaiting] = useState<Waiting[]>([]);
  const settled = useRef(new Map<string, ShownPrompt[]>());
  const visible = useRef(prompts);

  // 同一轮渲染前可能收到撤回或第二次点击，先同步更新可应答的请求。
  function show(next: ShownPrompt[]) {
    visible.current = next;
    render(next);
  }

  function find(id: string | number) {
    return visible.current.find((item) => String(item.request.id) === String(id));
  }

  function hasVaultEntry() {
    return visible.current.some(({ request }) => request.method === VAULT_ENTRY);
  }

  function receive(sender: HermesClient, request: ServerRequest) {
    if (sender !== client.current) return;
    if (request.method === VAULT_ENTRY && request.params.session_id !== session.current) {
      sender.decline(request.id, "plugin.request");
      return;
    }
    show(upsertPrompt(visible.current, request));
    const now = Date.now();
    setWaiting((list) => addWaiting(list, request, now));
    setIndicator((state) =>
      reduceIndicator(state, {
        type: "working",
        activity: applyRequest(state.activity, request.method, now),
        now,
      }),
    );
  }

  function finish(id: string | number, result?: unknown) {
    setWaiting((list) => removeWaiting(list, id));
    if (!find(id)) return;
    show(
      result === undefined
        ? expirePrompt(visible.current, id)
        : settlePrompt(visible.current, id, result),
    );
    rememberPrompt(settled.current, session.current || room.current || "", find(id));
    if (!hasVaultEntry()) {
      setIndicator((state) => afterRequest(state, clearRequest(state.activity), Date.now()));
    }
  }

  function dismissVaultEntries(connected: boolean) {
    for (const { request } of visible.current) {
      if (request.method !== VAULT_ENTRY) continue;
      finish(request.id);
      if (!connected) continue;
      try {
        client.current?.answer(request.id, { ok: true, value: null });
      } catch {
        // 换页时连接已断开，定向请求不得在下一条连接补发。
      }
    }
  }

  function declineOpenSecrets() {
    dismissVaultEntries(true);
    for (const { request, status } of visible.current) {
      if (status !== "open" || !(isVaultRequest(request.method) || request.method === "secret"))
        continue;
      try {
        client.current?.answer(request.id, declinedValue());
      } catch {
        // 旧网关正在关闭。
      }
    }
  }

  return {
    prompts,
    waiting,
    find,
    hasVaultEntry,
    receive,
    finish,
    dismissVaultEntries,
    declineOpenSecrets,
    select: (id = "") => show(settled.current.get(id) ?? []),
    restore: (id: string) => show(mergePrompts(visible.current, settled.current.get(id) ?? [])),
    clear() {
      settled.current.clear();
      show([]);
      setWaiting([]);
    },
  };
}
