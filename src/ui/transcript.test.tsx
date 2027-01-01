// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TimelineItem } from "../chat/reduce";
import { emptyWork, type LiveWork } from "../chat/status";
import { translate } from "../i18n";
import { SpeechContext, type Speech } from "./speech-context";
import { Transcript } from "./transcript";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

function user(id: string, text: string): TimelineItem {
  return { kind: "message", role: "user", id, text };
}

describe("message copying", () => {
  let host: HTMLDivElement;
  let root: Root;
  const items = [user("row-0", "first"), user("row-1", "second")];
  const find = (selector: string) => host.querySelector<HTMLElement>(selector)!;
  const active = () =>
    Array.from(
      host.querySelectorAll<HTMLElement>('[data-active="true"]'),
      (row) => row.dataset.cellId,
    );

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  function render(
    rows = items,
    scope = "session-1",
    options: { speech?: Speech; work?: LiveWork } = {},
  ) {
    act(() => {
      const transcript = (
        <Transcript
          t={(key) => translate("en", key)}
          scope={scope}
          items={rows}
          pending={false}
          prompts={[]}
          slots={[]}
          work={options.work ?? emptyWork()}
          serverUrl="http://localhost"
          profile="bot"
          profileLabel="Bot"
          onAnswer={vi.fn()}
          onReply={vi.fn()}
          bindJump={vi.fn()}
        />
      );
      root.render(
        options.speech ? (
          <SpeechContext.Provider value={options.speech}>{transcript}</SpeechContext.Provider>
        ) : (
          transcript
        ),
      );
    });
  }

  it("activates just one user bubble, toggles it and dismisses on blank space", () => {
    render();
    const first = find('[data-message-id="row-0"]');
    const second = find('[data-message-id="row-1"]');
    expect(active()).toEqual([]);
    act(() => first.click());
    expect(active()).toEqual(["row-0"]);
    expect(find('.msg-wrap[data-active="true"] > .cell-copy > button')).toBeTruthy();
    act(() => first.click());
    expect(active()).toEqual([]);
    act(() => first.click());
    act(() => second.click());
    expect(active()).toEqual(["row-1"]);
    act(() => find(".transcript").click());
    expect(active()).toEqual([]);
  });

  it("leaves the active bubble alone on links and text selection", () => {
    render([
      ...items,
      { kind: "message", role: "assistant", id: "reply", text: "[**go**](#part)" },
    ]);
    act(() => find(".user").click());
    act(() => find(".markdown a strong").click());
    expect(active()).toEqual(["row-0"]);
    const second = find('[data-cell-id="row-1"]');
    const selection = window.getSelection()!;
    selection.selectAllChildren(second);
    expect(selection.toString()).toBe("second");
    act(() => second.click());
    expect(active()).toEqual(["row-0"]);
  });

  it("copies only the shown Markdown and announces results outside searchable rows", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValueOnce(undefined);
    const body = "**details**\n\n- [link](https://example.org)";
    render([user("row-0", `> Bot: quoted\n\n${body}\nMEDIA:/tmp/report.pdf`), items[1]]);
    const statuses = host.querySelectorAll('.sr-only[role="status"][aria-live="polite"]');
    expect(statuses).toHaveLength(1);
    const status = statuses[0];
    expect(status.parentElement).toBe(find(".transcript"));
    expect(status.closest("[data-message-id]")).toBeNull();
    expect(status.textContent).toBe("");

    act(() => find(".user").click());
    const button = find('[data-active="true"] button[data-testid="cell-copy"]');
    await act(async () => button.click());
    expect(write).toHaveBeenCalledExactlyOnceWith(body);
    expect(active()).toEqual(["row-0"]);
    expect(button.parentElement?.dataset.state).toBe("copied");
    expect(status.textContent).toBe("Copied");

    write.mockRejectedValueOnce(new Error("denied"));
    await act(async () => button.click());
    expect(active()).toEqual(["row-0"]);
    expect(button.parentElement?.dataset.state).toBe("failed");
    expect(status.textContent).toBe("Could not copy");
    act(() => find('[data-cell-id="row-1"]').click());
    expect(button.parentElement?.dataset.state).toBe("idle");
    expect(status.textContent).toBe("");
  });

  it("does not carry focus or activation into a session with the same row id", () => {
    render();
    act(() => find(".cell-copy button").focus());
    expect(active()).toEqual(["row-0"]);
    render(items, "session-2");
    expect(active()).toEqual([]);
    expect(document.activeElement).not.toBe(find(".cell-copy button"));
    render();
    expect(active()).toEqual([]);
  });

  it("forgets a removed id even if the row comes back", () => {
    render();
    act(() => find(".user").click());
    expect(active()).toEqual(["row-0"]);
    render(items.slice(1));
    expect(active()).toEqual([]);
    render();
    expect(active()).toEqual([]);
  });

  it("omits the button for blank and attachment-only bubbles", () => {
    render([user("empty", ""), user("file", "MEDIA:/tmp/notes.txt")]);
    expect(host.querySelectorAll(".msg-wrap")).toHaveLength(2);
    expect(find(".file-card")).toBeTruthy();
    expect(find(".cell-copy")).toBeNull();
  });

  const table = "| a | b |\n| --- | --- |\n| 1 | 2 |";
  const code = "```js\nrun()\n```";

  it("moves activation from the user to the reply and copies only its shown Markdown", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValueOnce(undefined);
    const body = `- [link](https://example.org)\n\n${table}\n\n${code}`;
    render([
      items[0],
      {
        kind: "message",
        role: "assistant",
        id: "reply",
        actor: "Helper",
        text: `${body}\n::chart{type="bar"}\nMEDIA:/tmp/report.pdf\n/home/me/.hermes/notes.txt`,
      },
    ]);
    act(() => find(".user").click());
    expect(active()).toEqual(["row-0"]);
    act(() => find(".table-scroll td").click());
    expect(active()).toEqual(["reply"]);
    const button = find('.assistant-wrap[data-active="true"] .msg-tools > .cell-copy > button');
    await act(async () => button.click());
    expect(write).toHaveBeenCalledExactlyOnceWith(body);
    expect(button.parentElement?.dataset.state).toBe("copied");
    act(() => find("pre code").click());
    expect(active()).toEqual([]);
  });

  it("keeps reply and stop reading usable above copy while the assistant is active", () => {
    const stop = vi.fn();
    const speech: Speech = {
      available: true,
      speakingId: "reply",
      phase: "playing",
      speak: vi.fn(),
      stop,
      unlock: vi.fn(),
      problem: null,
    };
    render([{ kind: "message", role: "assistant", id: "reply", text: "Hi" }], "session-1", {
      speech,
    });
    act(() => find(".assistant").click());
    const tools = find(
      '.assistant-wrap.is-speaking[data-active="true"] .assistant-row > .msg-tools',
    );
    expect(tools.querySelector('.msg-actions > [data-testid="reply"]')).toBeTruthy();
    expect(tools.querySelector(".msg-actions + .cell-copy > button")).toBeTruthy();
    const reading = tools.querySelector<HTMLButtonElement>('.msg-actions > [data-testid="speak"]')!;
    expect(reading.getAttribute("aria-label")).toBe("Stop reading");
    act(() => reading.click());
    expect(stop).toHaveBeenCalledOnce();
    expect(active()).toEqual(["reply"]);
  });

  it.each([
    ["a table", table],
    ["a code block", code],
  ])("activates an assistant reply consisting only of %s", (_, text) => {
    render([{ kind: "message", role: "assistant", id: "reply", text }]);
    act(() => find(".assistant .markdown").click());
    expect(active()).toEqual(["reply"]);
    expect(find(".msg-tools .cell-copy button")).toBeTruthy();
  });

  it("omits copy and activation when a reply has no visible prose", () => {
    render([
      { kind: "message", role: "assistant", id: "blank", text: "  " },
      { kind: "message", role: "assistant", id: "chip", text: '::chart{type="bar"}' },
      { kind: "message", role: "assistant", id: "file", text: "MEDIA:/tmp/report.pdf" },
    ]);
    expect(host.querySelectorAll(".assistant-wrap")).toHaveLength(3);
    expect(find(".assistant-wrap[data-cell-id]")).toBeNull();
    expect(find(".cell-copy")).toBeNull();
  });

  it("copies the current streaming answer in the tail even when reply is unavailable", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValueOnce(undefined);
    const draft: TimelineItem = {
      kind: "message",
      role: "assistant",
      id: "live-1",
      streaming: true,
      text: "Starting",
    };
    render([draft]);
    act(() => find('.transcript-tail[data-mode="answer"] .assistant').click());
    expect(active()).toEqual(["live-1"]);
    render([{ ...draft, text: "**Updated**\n::chart{}" }], "session-1", {
      work: { subagentIds: [], processes: 1 },
    });
    const tail = find('.transcript-tail[data-mode="both"]');
    expect(tail.querySelector(".msg-actions")).toBeNull();
    const copy = tail.querySelector<HTMLButtonElement>(".msg-tools > .cell-copy > button")!;
    await act(async () => copy.click());
    expect(write).toHaveBeenCalledExactlyOnceWith("**Updated**");
    expect(active()).toEqual(["live-1"]);
  });
});
