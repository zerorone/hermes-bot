import { useRef } from "react";
import type { MessageKey } from "../i18n";
import { copyText } from "./clipboard";
import { CheckIcon, ClipboardIcon } from "./icons";

const labels = {
  idle: "chat.copy",
  copied: "chat.copied",
  failed: "chat.copyFailed",
} as const;

export function CellCopyButton(props: {
  t: (key: MessageKey) => string;
  text: string;
  state: "idle" | "copied" | "failed";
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
