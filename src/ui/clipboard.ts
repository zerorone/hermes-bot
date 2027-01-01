import { isTauri } from "../bridge/link";

export async function copyText(text: string): Promise<boolean> {
  if (isTauri()) {
    try {
      const { writeText } = await import("@tauri-apps/plugin-clipboard-manager");
      await writeText(text);
      return true;
    } catch {
      // The webview may still allow copying if the native plugin fails.
    }
  }

  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Some webviews refuse the async clipboard. Fall back to a hidden field.
  }

  try {
    const previous = document.activeElement;
    const field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.style.position = "fixed";
    field.style.opacity = "0";
    document.body.append(field);
    try {
      field.select();
      return document.execCommand("copy");
    } finally {
      field.remove();
      // Selecting the field steals focus; put it back on the control that asked to copy.
      if (previous instanceof HTMLElement && previous.isConnected)
        previous.focus({ preventScroll: true });
    }
  } catch {
    return false;
  }
}
