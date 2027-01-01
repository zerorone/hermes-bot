// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomLogEvent } from "../bots/rooms";
import type { ShownPrompt } from "../chat/clarify";
import type { QuoteDraft } from "../chat/quote";
import type { TimelineItem } from "../chat/reduce";
import { emptyWork, type LiveWork } from "../chat/status";
import { translate } from "../i18n";
import { SpeechContext, type Speech } from "./speech-context";
import { consumeDismiss, installOverlayEscape, pushOverlay, resetOverlayState } from "./overlays";
import { RoomTranscript, Transcript } from "./transcript";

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
    expect(host.querySelectorAll(".msg-wrap[data-cell-id]")).toHaveLength(0);
    resetOverlayState();
    act(() => find('[data-message-id="file"]').click());
    expect(active()).toEqual([]);
    expect(consumeDismiss()).toBe(false);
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

describe("notice cell copying", () => {
  let host: HTMLDivElement;
  let root: Root;
  const find = (selector: string) => host.querySelector<HTMLElement>(selector)!;
  const active = () =>
    Array.from(
      host.querySelectorAll<HTMLElement>('[data-active="true"]'),
      (row) => row.dataset.cellId,
    );
  const notice = (id: string, text: string): TimelineItem => ({
    kind: "message",
    role: "user",
    id,
    text,
    notice: true,
  });

  beforeEach(() => {
    host = document.createElement("div");
    host.className = "chat";
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  function render(rows: TimelineItem[]) {
    act(() => {
      root.render(
        <Transcript
          t={(key) => translate("en", key)}
          scope="session-1"
          items={rows}
          pending={false}
          prompts={[]}
          slots={[]}
          work={emptyWork()}
          serverUrl="http://localhost"
          profile="bot"
          profileLabel="Bot"
          onAnswer={vi.fn()}
          onReply={vi.fn()}
          bindJump={vi.fn()}
        />,
      );
    });
  }

  it("activates one notice at a time and toggles details from the summary", () => {
    render([user("row-0", "first"), notice("notice-1", "Scheduled report ready.")]);
    const wrap = find('.notice-wrap[data-message-id="notice-1"]');
    const details = wrap.querySelector<HTMLDetailsElement>("details.transcript-notice")!;
    expect(details.open).toBe(false);
    expect(active()).toEqual([]);

    act(() => find("summary").click());
    expect(details.open).toBe(true);
    expect(active()).toEqual(["notice-1"]);
    expect(find('.notice-wrap[data-active="true"] > .cell-copy > button')).toBeTruthy();

    act(() => find("summary").click());
    expect(details.open).toBe(false);
    expect(active()).toEqual([]);

    act(() => wrap.click());
    expect(active()).toEqual(["notice-1"]);
    act(() => find('[data-cell-id="row-0"]').click());
    expect(active()).toEqual(["row-0"]);
  });

  it("copies the notice body without the title, collapsed or expanded", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const body = "Enquanto a entrega ainda está em andamento.\n\nA confirmação já existe daí.";
    render([notice("notice-1", `  ${body}  `)]);
    const wrap = find(".notice-wrap");
    const details = wrap.querySelector<HTMLDetailsElement>("details.transcript-notice")!;
    expect(details.open).toBe(false);

    act(() => wrap.click());
    const button = find('.notice-wrap[data-active="true"] > .cell-copy > button');
    expect(details.contains(button)).toBe(false);
    await act(async () => button.click());
    expect(write).toHaveBeenLastCalledWith(body);
    expect(write.mock.calls.at(-1)?.[0]).not.toContain("Gateway notice");

    act(() => find("summary").click());
    expect(details.open).toBe(true);
    act(() => wrap.click());
    await act(async () => button.click());
    expect(details.open).toBe(true);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(body);
  });

  it("leaves the active notice alone on controls inside it", async () => {
    render([notice("notice-1", "Scheduled report ready.")]);
    const wrap = find(".notice-wrap");
    act(() => wrap.click());
    expect(active()).toEqual(["notice-1"]);
    await act(async () => find('.notice-wrap[data-active="true"] > .cell-copy > button').click());
    expect(active()).toEqual(["notice-1"]);
    const link = document.createElement("a");
    link.href = "#part";
    link.textContent = "link";
    wrap.querySelector(".notice-body")!.append(link);
    act(() => link.click());
    expect(active()).toEqual(["notice-1"]);
  });

  it("keeps data-message-id on the notice wrapper for search", () => {
    render([notice("notice-1", "Scheduled report ready.")]);
    const rows = host.querySelectorAll('.chat [data-message-id="notice-1"]');
    expect(rows).toHaveLength(1);
    expect(rows[0].classList.contains("notice-wrap")).toBe(true);
    expect(host.querySelector(".transcript-notice[data-message-id]")).toBeNull();
    expect(find(".notice-wrap details.transcript-notice")).toBeTruthy();
  });

  it("omits the copy button for a blank notice", () => {
    render([notice("blank", "   ")]);
    expect(find('.notice-wrap[data-message-id="blank"]')).toBeTruthy();
    expect(find(".notice-wrap[data-cell-id]")).toBeNull();
    expect(find(".cell-copy")).toBeNull();
    resetOverlayState();
    act(() => find('.notice-wrap[data-message-id="blank"]').click());
    expect(active()).toEqual([]);
    expect(consumeDismiss()).toBe(false);
  });

  it("keeps tight grouping on the notice wrapper", () => {
    render([user("row-0", "hello"), notice("notice-1", "Scheduled report ready.")]);
    const wrap = find('.notice-wrap.tight[data-message-id="notice-1"]');
    expect(wrap.querySelector("details.transcript-notice")).toBeTruthy();
    expect(wrap.querySelector("details.tight")).toBeNull();
  });
});

describe("room transcript copying and lifecycle", () => {
  let host: HTMLDivElement;
  let root: Root;
  const find = (selector: string) => host.querySelector<HTMLElement>(selector)!;
  const activeIn = (testId: string) =>
    Array.from(
      find(`[data-testid="${testId}"]`).querySelectorAll<HTMLElement>('[data-active="true"]'),
      (row) => row.dataset.cellId,
    );
  const active = () => activeIn("room-log");

  const roomEvent = (
    kind: string,
    id: string,
    text: string,
    actor?: { display_name: string; profile: string },
  ): RoomLogEvent => ({
    seq: 1,
    event_id: id,
    kind,
    ...(actor ? { actor } : {}),
    payload: { text },
  });

  const roomRows = [
    roomEvent("message.user", "row-0", "> Bot: quoted\n\n**own**\nMEDIA:/tmp/notes.pdf"),
    roomEvent("message.member", "row-1", '**answer**\n::chart{type="bar"}\nMEDIA:/tmp/report.pdf', {
      display_name: "Helper",
      profile: "helper",
    }),
    roomEvent("message.user", "notice-1", "[System: gateway notice]"),
  ];

  const prompt: ShownPrompt = {
    request: { id: 1, method: "approval", params: { command: "ls" } },
    status: "open",
    locked: {},
  };

  beforeEach(() => {
    host = document.createElement("div");
    host.className = "chat";
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  function renderRoom(
    events: RoomLogEvent[] = roomRows,
    scope = "room-1",
    prompts: ShownPrompt[] = [],
  ) {
    act(() => {
      root.render(
        <RoomTranscript
          t={(key) => translate("en", key)}
          scope={scope}
          events={events}
          pending={false}
          prompts={prompts}
          serverUrl="http://localhost"
          cards={{}}
          onAnswer={vi.fn()}
          onReply={vi.fn()}
          bindJump={vi.fn()}
        />,
      );
    });
  }

  function renderBot(rows: TimelineItem[], scope = "session-1", prompts: ShownPrompt[] = []) {
    act(() => {
      root.render(
        <Transcript
          t={(key) => translate("en", key)}
          scope={scope}
          items={rows}
          pending={false}
          prompts={prompts}
          slots={[]}
          work={emptyWork()}
          serverUrl="http://localhost"
          profile="bot"
          profileLabel="Bot"
          onAnswer={vi.fn()}
          onReply={vi.fn()}
          bindJump={vi.fn()}
        />,
      );
    });
  }

  it("activates and copies room user, member, and notice cells", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    renderRoom();
    expect(active()).toEqual([]);

    act(() => find('[data-message-id="row-0"]').click());
    expect(active()).toEqual(["row-0"]);
    await act(async () => find('.msg-wrap[data-active="true"] > .cell-copy > button').click());
    expect(write).toHaveBeenLastCalledWith("**own**");

    act(() => find('[data-message-id="row-1"] .assistant .markdown').click());
    expect(active()).toEqual(["row-1"]);
    await act(async () =>
      find('.assistant-wrap[data-active="true"] .msg-tools > .cell-copy > button').click(),
    );
    expect(write).toHaveBeenLastCalledWith("**answer**");

    act(() => find(".notice-wrap").click());
    expect(active()).toEqual(["notice-1"]);
    await act(async () => find('.notice-wrap[data-active="true"] > .cell-copy > button').click());
    expect(write).toHaveBeenLastCalledWith("[System: gateway notice]");
    expect(write).toHaveBeenCalledTimes(3);
  });

  it("keeps bot chat and room activation independent", () => {
    act(() => {
      root.render(
        <>
          <Transcript
            t={(key) => translate("en", key)}
            scope="session-1"
            items={[user("row-0", "bot")]}
            pending={false}
            prompts={[]}
            slots={[]}
            work={emptyWork()}
            serverUrl="http://localhost"
            profile="bot"
            profileLabel="Bot"
            onAnswer={vi.fn()}
            onReply={vi.fn()}
            bindJump={vi.fn()}
          />
          <RoomTranscript
            t={(key) => translate("en", key)}
            scope="room-1"
            events={[roomEvent("message.user", "row-0", "room")]}
            pending={false}
            prompts={[]}
            serverUrl="http://localhost"
            cards={{}}
            onAnswer={vi.fn()}
            onReply={vi.fn()}
            bindJump={vi.fn()}
          />
        </>,
      );
    });
    const botRow = find('[data-testid="message-list"] [data-cell-id="row-0"]');
    const roomRow = find('[data-testid="room-log"] [data-cell-id="row-0"]');

    act(() => botRow.click());
    expect(activeIn("message-list")).toEqual(["row-0"]);
    expect(active()).toEqual([]);

    act(() => roomRow.click());
    expect(activeIn("message-list")).toEqual(["row-0"]);
    expect(active()).toEqual(["row-0"]);

    act(() => find('[data-testid="message-list"]').click());
    expect(activeIn("message-list")).toEqual([]);
    expect(active()).toEqual(["row-0"]);
  });

  it("dismisses room activation on scope change and a missing id, even when ids repeat", () => {
    renderRoom(roomRows, "room-1");
    act(() => find('[data-message-id="row-0"]').click());
    expect(active()).toEqual(["row-0"]);

    renderRoom(roomRows, "room-2");
    expect(active()).toEqual([]);
    renderRoom(roomRows, "room-1");
    expect(active()).toEqual([]);

    act(() => find('[data-message-id="row-0"]').click());
    renderRoom(roomRows.slice(1), "room-1");
    expect(active()).toEqual([]);
    renderRoom(roomRows, "room-1");
    expect(active()).toEqual([]);
  });

  it("dismisses on pointerdown outside the transcript and keeps it inside", () => {
    const add = vi.spyOn(document, "addEventListener");
    const remove = vi.spyOn(document, "removeEventListener");
    const pointerAdds = () => add.mock.calls.filter(([type]) => type === "pointerdown").length;
    renderRoom();
    expect(pointerAdds()).toBe(0);

    act(() => find('[data-message-id="row-0"]').click());
    expect(active()).toEqual(["row-0"]);
    expect(pointerAdds()).toBe(1);

    act(() =>
      find('[data-message-id="row-0"]').dispatchEvent(new Event("pointerdown", { bubbles: true })),
    );
    expect(active()).toEqual(["row-0"]);

    act(() => document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(active()).toEqual([]);
    expect(remove.mock.calls.some(([type]) => type === "pointerdown")).toBe(true);
  });

  it("dismisses bot chat activation on pointerdown outside its transcript", () => {
    renderBot([user("row-0", "bot")]);
    act(() => find(".user").click());
    expect(activeIn("message-list")).toEqual(["row-0"]);
    act(() => find(".transcript").dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(activeIn("message-list")).toEqual(["row-0"]);
    act(() => document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(activeIn("message-list")).toEqual([]);
  });

  it("omits copy buttons for attachment-only, directive-only, and blank room cells", () => {
    renderRoom([
      roomEvent("message.user", "file", "MEDIA:/tmp/notes.txt"),
      roomEvent("message.member", "chip", '::chart{type="bar"}', {
        display_name: "Helper",
        profile: "helper",
      }),
      roomEvent("message.user", "blank", ""),
    ]);
    expect(host.querySelectorAll(".msg-wrap, .assistant-wrap")).toHaveLength(3);
    expect(find(".file-card")).toBeTruthy();
    expect(find(".cell-copy")).toBeNull();
  });

  it("does not activate status lines, error lines, the tail, or prompt cards", () => {
    renderBot(
      [
        { kind: "status", id: "status-1", text: "working" },
        { kind: "error", id: "error-1", text: "boom" },
        { kind: "message", role: "assistant", id: "reply", text: "hi" },
      ],
      "session-1",
      [prompt],
    );
    for (const selector of [".line.error", ".line:not(.error)", ".transcript-tail", ".prompt"]) {
      act(() => find(selector).click());
      expect(activeIn("message-list")).toEqual([]);
      expect(find(selector).closest("[data-cell-id]")).toBeNull();
    }
    expect(host.querySelectorAll("[data-cell-id]")).toHaveLength(1);
  });

  it("does not activate the room tail or prompt cards", () => {
    renderRoom(roomRows, "room-1", [prompt]);
    for (const selector of [".transcript-tail", ".prompt"]) {
      act(() => find(selector).click());
      expect(active()).toEqual([]);
      expect(find(selector).closest("[data-cell-id]")).toBeNull();
    }
  });
});

describe("keyboard and screen reader access", () => {
  let host: HTMLDivElement;
  let root: Root;
  const find = (selector: string) => host.querySelector<HTMLElement>(selector)!;
  const active = () =>
    Array.from(
      host.querySelectorAll<HTMLElement>('[data-active="true"]'),
      (row) => row.dataset.cellId,
    );
  const roomEvent = (kind: string, id: string, text: string): RoomLogEvent => ({
    seq: 1,
    event_id: id,
    kind,
    payload: { text },
  });
  const roomRows = [
    roomEvent("message.user", "row-0", "first"),
    roomEvent("message.user", "row-1", "second"),
  ];

  beforeEach(() => {
    installOverlayEscape();
    resetOverlayState();
    host = document.createElement("div");
    host.className = "chat";
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    resetOverlayState();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function renderBot(rows: TimelineItem[] = [user("row-0", "first"), user("row-1", "second")]) {
    act(() => {
      root.render(
        <Transcript
          t={(key) => translate("en", key)}
          scope="session-1"
          items={rows}
          pending={false}
          prompts={[]}
          slots={[]}
          work={emptyWork()}
          serverUrl="http://localhost"
          profile="bot"
          profileLabel="Bot"
          onAnswer={vi.fn()}
          onReply={vi.fn()}
          bindJump={vi.fn()}
        />,
      );
    });
  }

  function renderRoom(events: RoomLogEvent[] = roomRows, pending = false) {
    act(() => {
      root.render(
        <RoomTranscript
          t={(key) => translate("en", key)}
          scope="room-1"
          events={events}
          pending={pending}
          prompts={[]}
          serverUrl="http://localhost"
          cards={{}}
          onAnswer={vi.fn()}
          onReply={vi.fn()}
          bindJump={vi.fn()}
        />,
      );
    });
  }

  it("keeps an inactive copy button in the tab order and activates its cell on focus", () => {
    renderBot();
    const button = find('[data-cell-id="row-0"] button[data-testid="cell-copy"]');
    expect(button.tabIndex).toBe(0);
    expect(button.hasAttribute("tabindex")).toBe(false);
    expect((button as HTMLButtonElement).disabled).toBe(false);
    expect(active()).toEqual([]);

    act(() => button.focus());
    expect(document.activeElement).toBe(button);
    expect(active()).toEqual(["row-0"]);
    expect(find('.msg-wrap[data-active="true"] > .cell-copy > button')).toBe(button);
  });

  it("copies from the focused button and announces the result", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    renderBot();
    const button = find('[data-cell-id="row-0"] button[data-testid="cell-copy"]');
    const status = find('.sr-only[role="status"]');
    expect(status.parentElement).toBe(find(".transcript"));
    expect(status.closest("[data-message-id]")).toBeNull();
    expect(status.textContent).toBe("");

    act(() => button.focus());
    await act(async () => button.click());
    expect(write).toHaveBeenCalledExactlyOnceWith("first");
    expect(active()).toEqual(["row-0"]);
    expect(button.parentElement?.dataset.state).toBe("copied");
    expect(status.textContent).toBe("Copied");
  });

  it("collapses the active cell and blurs its button on Escape", async () => {
    vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    renderBot();
    const button = find('[data-cell-id="row-0"] button[data-testid="cell-copy"]');
    act(() => button.focus());
    await act(async () => button.click());
    expect(active()).toEqual(["row-0"]);
    expect(find('.sr-only[role="status"]').textContent).toBe("Copied");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(active()).toEqual([]);
    expect(document.activeElement).not.toBe(button);
    expect(button.parentElement?.dataset.state).toBe("idle");
    expect(find('.sr-only[role="status"]').textContent).toBe("");
  });

  it("collapses the active cell on the Android back path", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
    renderBot();
    const button = find('[data-cell-id="row-0"] button[data-testid="cell-copy"]');
    act(() => button.focus());
    const closed: string[] = [];
    pushOverlay("thread", () => closed.push("thread"));
    expect(active()).toEqual(["row-0"]);

    act(() => {
      expect(consumeDismiss()).toBe(true);
    });
    expect(closed).toEqual([]);
    expect(active()).toEqual([]);
    expect(document.activeElement).not.toBe(button);

    vi.setSystemTime(new Date("2026-12-09T12:00:01Z"));
    act(() => {
      expect(consumeDismiss()).toBe(true);
    });
    expect(closed).toEqual(["thread"]);
  });

  it("blurs the focused copy button when blank space or outside pointerdown collapses the cell", () => {
    renderBot();
    const button = find('[data-cell-id="row-0"] button[data-testid="cell-copy"]');
    act(() => button.focus());
    expect(active()).toEqual(["row-0"]);
    act(() => find(".transcript").click());
    expect(active()).toEqual([]);
    expect(document.activeElement).not.toBe(button);
    expect(button.parentElement?.matches(":focus-within")).toBe(false);

    act(() => button.focus());
    expect(active()).toEqual(["row-0"]);
    act(() => {
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(active()).toEqual([]);
    expect(document.activeElement).not.toBe(button);
    expect(button.parentElement?.matches(":focus-within")).toBe(false);
  });

  it("announces room copy results outside searchable rows and clears them on dismissal", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    renderRoom();
    const statuses = host.querySelectorAll('.sr-only[role="status"][aria-live="polite"]');
    expect(statuses).toHaveLength(1);
    const status = statuses[0];
    expect(status.parentElement).toBe(find(".transcript"));
    expect(status.closest("[data-message-id]")).toBeNull();
    expect(status.textContent).toBe("");

    act(() => find('[data-message-id="row-0"]').click());
    const button = find('.msg-wrap[data-active="true"] > .cell-copy > button');
    await act(async () => button.click());
    expect(write).toHaveBeenCalledExactlyOnceWith("first");
    expect(status.textContent).toBe("Copied");

    write.mockRejectedValueOnce(new Error("denied"));
    await act(async () => button.click());
    expect(status.textContent).toBe("Could not copy");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(active()).toEqual([]);
    expect(status.textContent).toBe("");
  });

  it("keeps the room status region on the pending skeleton and empty branches", () => {
    renderRoom([], true);
    expect(find('.sr-only[role="status"]').parentElement?.className).toContain("transcript");
    expect(find(".sr-only").closest("[data-message-id]")).toBeNull();

    renderRoom([], false);
    const status = find('.sr-only[role="status"]');
    expect(status.parentElement?.className).toContain("transcript");
    expect(status.textContent).toBe("");
  });

  it("resets the copy state to idle and clears the announcement after 1.6s", async () => {
    vi.useFakeTimers();
    vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    renderBot([user("row-0", "first")]);
    const button = find('button[data-testid="cell-copy"]');
    act(() => button.focus());
    await act(async () => button.click());
    expect(button.parentElement?.dataset.state).toBe("copied");
    expect(find('.sr-only[role="status"]').textContent).toBe("Copied");

    act(() => {
      vi.advanceTimersByTime(1599);
    });
    expect(button.parentElement?.dataset.state).toBe("copied");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(button.parentElement?.dataset.state).toBe("idle");
    expect(find('.sr-only[role="status"]').textContent).toBe("");
    expect(active()).toEqual(["row-0"]);
  });
});

describe("touch gestures and the reply guard", () => {
  let host: HTMLDivElement;
  let root: Root;
  const onReply = vi.fn<(quote: QuoteDraft) => void>();
  const find = (selector: string) => host.querySelector<HTMLElement>(selector)!;
  const active = () =>
    Array.from(
      host.querySelectorAll<HTMLElement>('[data-active="true"]'),
      (row) => row.dataset.cellId,
    );
  const answers: TimelineItem[] = [
    { kind: "message", role: "assistant", id: "bot-1", text: "first answer" },
    { kind: "message", role: "assistant", id: "bot-2", text: "second answer" },
  ];

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement("div");
    host.className = "chat";
    document.body.append(host);
    root = createRoot(host);
    onReply.mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function renderBot(items = answers) {
    act(() => {
      root.render(
        <Transcript
          t={(key) => translate("en", key)}
          scope="session-1"
          items={items}
          pending={false}
          prompts={[]}
          slots={[]}
          work={emptyWork()}
          serverUrl="http://localhost"
          profile="bot"
          profileLabel="Bot"
          onAnswer={vi.fn()}
          onReply={onReply}
          bindJump={vi.fn()}
        />,
      );
    });
  }

  // A short left swipe satisfies replyGesture without waiting on a timer.
  function swipeReply(id: string) {
    const bubble = find(`[data-message-id="${id}"] .assistant`);
    act(() => {
      bubble.dispatchEvent(
        new window.PointerEvent("pointerdown", {
          bubbles: true,
          clientX: 120,
          clientY: 80,
          button: 0,
        }),
      );
      bubble.dispatchEvent(
        new window.PointerEvent("pointerup", {
          bubbles: true,
          clientX: 60,
          clientY: 80,
          button: 0,
        }),
      );
    });
  }

  function clickBubble(id: string) {
    act(() => find(`[data-message-id="${id}"] .assistant .markdown`).click());
  }

  it("replies on a swipe and ignores the click that follows within 400ms", () => {
    renderBot();
    swipeReply("bot-1");
    expect(onReply).toHaveBeenCalledTimes(1);
    clickBubble("bot-1");
    expect(active()).toEqual([]);

    act(() => find('[data-message-id="bot-1"] .assistant .markdown').click());
    expect(active()).toEqual(["bot-1"]);
    swipeReply("bot-1");
    expect(onReply).toHaveBeenCalledTimes(2);
    clickBubble("bot-1");
    expect(active()).toEqual(["bot-1"]);
  });

  it("lets a normal click through once the 400ms guard has passed", () => {
    renderBot();
    swipeReply("bot-1");
    act(() => {
      vi.advanceTimersByTime(401);
    });
    clickBubble("bot-1");
    expect(active()).toEqual(["bot-1"]);
    expect(onReply).toHaveBeenCalledTimes(1);
    clickBubble("bot-1");
    expect(active()).toEqual([]);
  });

  it("resets the guard for each gesture in a row", () => {
    renderBot();
    swipeReply("bot-1");
    clickBubble("bot-1");
    expect(active()).toEqual([]);
    swipeReply("bot-1");
    expect(onReply).toHaveBeenCalledTimes(2);
    clickBubble("bot-1");
    expect(active()).toEqual([]);
    act(() => {
      vi.advanceTimersByTime(401);
    });
    clickBubble("bot-1");
    expect(active()).toEqual(["bot-1"]);
  });

  it("activates without replying on a plain click", () => {
    renderBot();
    clickBubble("bot-1");
    expect(active()).toEqual(["bot-1"]);
    expect(onReply).not.toHaveBeenCalled();
  });

  it("leaves user and notice cells unaffected by the guard", () => {
    renderBot([user("row-0", "mine"), ...answers]);
    act(() => find('[data-message-id="row-0"]').click());
    expect(active()).toEqual(["row-0"]);
    expect(onReply).not.toHaveBeenCalled();

    act(() => root.unmount());
    root = createRoot(host);
    act(() => {
      root.render(
        <RoomTranscript
          t={(key) => translate("en", key)}
          scope="room-1"
          events={[
            {
              seq: 1,
              event_id: "notice-1",
              kind: "message.user",
              payload: { text: "[System: gateway notice]" },
            },
          ]}
          pending={false}
          prompts={[]}
          serverUrl="http://localhost"
          cards={{}}
          onAnswer={vi.fn()}
          onReply={onReply}
          bindJump={vi.fn()}
        />,
      );
    });
    act(() => find(".notice-wrap").click());
    expect(active()).toEqual(["notice-1"]);
    expect(onReply).not.toHaveBeenCalled();
  });
});
