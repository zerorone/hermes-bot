import { useEffect, useRef, useState, type MouseEvent, type RefObject } from "react";
import type { MessageKey } from "../i18n";
import { copyText } from "./clipboard";
import { useOverlay } from "./overlays";
import { CheckIcon, ClipboardIcon } from "./icons";

const labels = {
  idle: "chat.copy",
  copied: "chat.copied",
  failed: "chat.copyFailed",
} as const;

type CopyState = keyof typeof labels;

export function useActiveCell(
  scope: string,
  items: readonly { id: string }[],
  container?: RefObject<HTMLElement | null>,
) {
  const [active, setActive] = useState<{
    cell: { scope: string; id: string };
    state: CopyState;
  } | null>(null);
  const cell = active?.cell;
  if (cell && (cell.scope !== scope || !items.some((item) => item.id === cell.id))) {
    setActive(null);
  }

  useEffect(() => {
    if (!active || active.state === "idle") return;
    const timer = setTimeout(() => {
      setActive((current) => (current === active ? { ...active, state: "idle" } : current));
    }, 1600);
    return () => clearTimeout(timer);
  }, [active]);

  const hasActive = cell != null;

  useEffect(() => {
    if (!hasActive || !container) return;
    const onPointerDown = (event: PointerEvent) => {
      const root = container.current;
      if (root && event.target instanceof Node && !root.contains(event.target)) dismiss();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [hasActive, container]);

  function focus(id: string) {
    if (cell?.id !== id) setActive({ cell: { scope, id }, state: "idle" });
  }

  function dismiss() {
    const focused = document.activeElement;
    // :focus-within keeps the slot visible, so collapse has to release focus too.
    if (focused instanceof HTMLElement && focused.closest(".cell-copy")) focused.blur();
    setActive(null);
  }

  function onClick(event: MouseEvent) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest('a, button, input, select, textarea, [role="button"]')) return;
    if (window.getSelection()?.toString()) return;
    const id = target.closest<HTMLElement>("[data-cell-id]")?.dataset.cellId;
    if (id == null || id === cell?.id) dismiss();
    else focus(id);
  }

  useOverlay("cell", hasActive, dismiss);

  function result(id: string, ok: boolean) {
    if (cell?.id !== id) return;
    // A pending write may finish after the same row has been reopened.
    setActive((current) =>
      current?.cell === cell ? { cell, state: ok ? "copied" : "failed" } : current,
    );
  }

  const state = active?.state ?? "idle";
  const announcement = state === "idle" ? null : labels[state];
  return { scope, id: cell?.id ?? null, state, announcement, onClick, focus, result };
}

export function CellCopyButton(props: {
  t: (key: MessageKey) => string;
  text: string;
  state: CopyState;
  onResult: (ok: boolean) => void;
  onFocus?: () => void;
}) {
  const copying = useRef(false);
  if (!props.text.trim()) return null;

  const label = props.t(labels[props.state]);

  async function copy() {
    if (copying.current) return;
    copying.current = true;
    const ok = await copyText(props.text);
    copying.current = false;
    props.onResult(ok);
  }

  return (
    <span className="cell-copy" data-state={props.state}>
      <button
        type="button"
        data-testid="cell-copy"
        aria-label={label}
        title={label}
        onFocus={props.onFocus}
        onClick={copy}
      >
        {props.state === "copied" ? <CheckIcon /> : <ClipboardIcon />}
      </button>
    </span>
  );
}
