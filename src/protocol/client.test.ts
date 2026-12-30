import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WS from "ws";
import { startMock } from "../../mock/gateway.mjs";
import { gatewayWebSocketUrl, mintGatewayTicket, passwordLogin, websocketProtocols } from "./auth";
import { HermesClient } from "./client";
import type { GatewayEvent } from "./frames";
import { adaptSocket, type FrameSocket } from "./socket";

function dial(url: string, protocols: string[], origin?: string): FrameSocket {
  const ws = new WS(url, protocols, origin ? { origin } : undefined);
  return adaptSocket(ws as unknown as Parameters<typeof adaptSocket>[0]);
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 30));
}

describe("gateway client", () => {
  let mock: Awaited<ReturnType<typeof startMock>>;

  beforeAll(async () => {
    mock = await startMock();
  });

  afterAll(async () => {
    await mock.close();
  });

  async function connect(origin?: string): Promise<HermesClient> {
    const jar = await passwordLogin(mock.url, "demo", "demo");
    const { ticket } = await mintGatewayTicket(mock.url, jar);
    const client = new HermesClient();
    const socket = dial(gatewayWebSocketUrl(mock.url), websocketProtocols(ticket), origin);
    const ready = await client.attach(socket);
    expect(ready.sessionAuthority).toBe(true);
    expect(gatewayWebSocketUrl(mock.url).includes(ticket)).toBe(false);
    return client;
  }

  it("refuses a foreign websocket origin and a reused ticket", async () => {
    const jar = await passwordLogin(mock.url, "demo", "demo");
    const { ticket } = await mintGatewayTicket(mock.url, jar);
    const url = gatewayWebSocketUrl(mock.url);
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WS(url, websocketProtocols(ticket), { origin: "https://evil.example" });
        ws.once("open", () => reject(new Error("foreign origin was accepted")));
        ws.once("unexpected-response", () => resolve());
        ws.once("error", () => resolve());
      }),
    ).resolves.toBeUndefined();

    const again = new WS(url, websocketProtocols(ticket));
    await new Promise<void>((resolve) => {
      again.once("unexpected-response", () => resolve());
      again.once("error", () => resolve());
    });
    again.close();
  });

  it("lists profiles and stored sessions, then streams a prompt", async () => {
    const client = await connect();
    const profiles = await client.request<{
      profiles: Array<{ name: string; ui_meta?: { "hermes-bots"?: { color?: string } } }>;
    }>("profiles.list", {});
    expect(profiles.profiles.map((profile) => profile.name)).toEqual(["default", "pesquisa"]);
    expect(profiles.profiles[1]?.ui_meta?.["hermes-bots"]?.color).toBe("#e06a1f");

    await expect(
      client.request("session.list", { profile: "default", scope: "live" }),
    ).rejects.toThrow(/stored/);
    const listed = await client.request<{ sessions: Array<{ session_id: string; title: string }> }>(
      "session.list",
      {
        profile: "default",
        scope: "stored",
        picker: true,
        limit: 50,
      },
    );
    expect(listed.sessions[0]?.title).toBe("Welcome");

    const resumed = await client.request<{
      messages: unknown[];
      last_sequence: number;
      replay_epoch: string;
    }>("session.resume", { profile: "default", session_id: "s-welcome" });
    expect(resumed.messages.length).toBeGreaterThan(0);
    expect(client.cursor("s-welcome")?.seq).toBe(resumed.last_sequence);
    expect(client.cursor("s-welcome")?.epoch).toBe(resumed.replay_epoch);

    const events: GatewayEvent[] = [];
    client.onEvent((event) => events.push(event));
    await client.submitPrompt({
      profile: "default",
      session_id: "s-welcome",
      text: "listar tarefas",
    });
    await expect
      .poll(() => events.some((event) => event.type === "message.complete"), { timeout: 4000 })
      .toBe(true);
    expect(events.some((event) => event.type === "tool.start")).toBe(true);
    expect(events.some((event) => event.type === "message.delta")).toBe(true);

    const calls = (await fetch(`${mock.url}/mock/calls`).then((response) =>
      response.json(),
    )) as Array<{
      method: string;
      params: { submission_id?: string; scope?: string };
    }>;
    const submit = calls.filter((call) => call.method === "prompt.submit").at(-1);
    expect(submit?.params.submission_id).toMatch(/.+/);
    expect(submit?.params).toHaveProperty("clarify_batch", true);
    expect(
      calls.some((call) => call.method === "session.list" && call.params.scope === "stored"),
    ).toBe(true);
    client.close();
  });

  it("answers an approval request after other listeners unsubscribe", async () => {
    const client = await connect();
    await client.request("session.resume", { profile: "default", session_id: "s-welcome" });
    const requests: Array<{
      id: string | number;
      method: string;
      params: Record<string, unknown>;
    }> = [];
    client.onServerRequest((request) => requests.push(request));
    const events: GatewayEvent[] = [];
    client.onEvent((event) => events.push(event));
    const removed = vi.fn();
    const offEvent = client.onEvent(removed);
    const offRequest = client.onServerRequest(removed);
    offEvent();
    offRequest();
    const pending = client.submitPrompt({
      profile: "default",
      session_id: "s-welcome",
      text: "NEEDS_APPROVAL deploy",
    });
    await expect.poll(() => requests.length, { timeout: 4000 }).toBeGreaterThan(0);
    const approval = requests[0];
    expect(approval?.method).toBe("approval");
    expect(approval?.params.command).toBe("echo approved");
    client.answer(approval!.id, { choice: "once" });
    await pending;
    await expect
      .poll(() => events.some((event) => event.type === "message.complete"), { timeout: 4000 })
      .toBe(true);
    expect(removed).not.toHaveBeenCalled();
    client.close();
  });

  it("cancels an unknown server request and records a clarify result", async () => {
    const client = await connect();
    await client.request("session.resume", { profile: "default", session_id: "s-welcome" });
    await fetch(`${mock.url}/mock/replies?clear=1`);
    const events: GatewayEvent[] = [];
    client.onEvent((event) => events.push(event));
    const unknown = client.submitPrompt({
      profile: "default",
      session_id: "s-welcome",
      text: "NEEDS_UNKNOWN",
    });
    await unknown;
    await expect
      .poll(
        async () => {
          const replies = (await fetch(`${mock.url}/mock/replies`).then((response) =>
            response.json(),
          )) as Array<{ error?: { code?: number; message?: string } }>;
          return replies.some(
            (reply) =>
              reply.error?.code === -32601 &&
              String(reply.error?.message).includes("widget.mystery"),
          );
        },
        { timeout: 4000 },
      )
      .toBe(true);
    await expect
      .poll(() => events.some((event) => event.type === "message.complete"), { timeout: 4000 })
      .toBe(true);

    await fetch(`${mock.url}/mock/replies?clear=1`);
    const batches: Record<string, unknown>[] = [];
    client.onServerRequest((request) => {
      if (request.method !== "clarify") return;
      batches.push(request.params);
      client.answer(request.id, {
        answers: { tone: "Warm", sections: '["Services","Process"]', q1: "Friday" },
        outcome: "submitted",
      });
    });
    const clarify = client.submitPrompt({
      profile: "default",
      session_id: "s-welcome",
      text: "NEEDS_CLARIFY",
    });
    await clarify;
    await expect
      .poll(
        async () => {
          const replies = (await fetch(`${mock.url}/mock/replies`).then((response) =>
            response.json(),
          )) as Array<{ result?: { outcome?: string; answers?: { tone?: string } } }>;
          return replies.some(
            (reply) =>
              reply.result?.outcome === "submitted" && reply.result.answers?.tone === "Warm",
          );
        },
        { timeout: 4000 },
      )
      .toBe(true);
    await expect
      .poll(() => events.filter((event) => event.type === "message.complete").length >= 2, {
        timeout: 4000,
      })
      .toBe(true);

    expect(batches).toEqual([
      {
        session_id: "s-welcome",
        questions: [
          expect.objectContaining({ qid: "tone" }),
          expect.objectContaining({ qid: "sections", multi_select: true }),
          expect.objectContaining({ qid: "q1" }),
        ],
      },
    ]);

    const cancelEvents: GatewayEvent[] = [];
    client.onEvent((event) => cancelEvents.push(event));
    const cancel = client.submitPrompt({
      profile: "default",
      session_id: "s-welcome",
      text: "NEEDS_CANCEL",
    });
    await cancel;
    await expect
      .poll(
        () =>
          cancelEvents.some(
            (event) => event.type === "request.cancel" && event.payload?.reason === "timeout",
          ),
        { timeout: 4000 },
      )
      .toBe(true);
    await expect
      .poll(() => cancelEvents.some((event) => event.type === "message.complete"), {
        timeout: 4000,
      })
      .toBe(true);
    client.close();
  });

  it("replays with last_sequence and replay_epoch and keeps live frames in order", async () => {
    const client = await connect();
    const resumed = await client.request<{ last_sequence: number; replay_epoch: string }>(
      "session.resume",
      {
        profile: "pesquisa",
        session_id: "s-viagem",
      },
    );
    const seen: string[] = [];
    client.onEvent((event) => {
      if (event.type === "message.delta" && typeof event.payload?.text === "string")
        seen.push(event.payload.text);
    });
    client.close();
    await settle();

    await fetch(`${mock.url}/mock/inject`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        profile: "pesquisa",
        session_id: "s-viagem",
        type: "message.delta",
        payload: { text: "perdido" },
        live: false,
      }),
    });
    await fetch(`${mock.url}/mock/hold`, { method: "POST" });

    const jar = await passwordLogin(mock.url, "demo", "demo");
    const { ticket } = await mintGatewayTicket(mock.url, jar);
    const attaching = client.attach(
      dial(gatewayWebSocketUrl(mock.url), websocketProtocols(ticket)),
    );

    await expect
      .poll(async () => {
        const calls = (await fetch(`${mock.url}/mock/calls`).then((response) =>
          response.json(),
        )) as Array<{
          method: string;
          params: { last_sequence?: number; replay_epoch?: string; session_id?: string };
        }>;
        return calls.some(
          (call) =>
            call.method === "session.events.since" &&
            call.params.session_id === "s-viagem" &&
            call.params.last_sequence === resumed.last_sequence &&
            call.params.replay_epoch === resumed.replay_epoch,
        );
      })
      .toBe(true);

    await fetch(`${mock.url}/mock/inject`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        profile: "pesquisa",
        session_id: "s-viagem",
        type: "message.delta",
        payload: { text: "ao-vivo" },
        live: true,
      }),
    });
    await fetch(`${mock.url}/mock/release`, { method: "POST" });
    await attaching;
    await settle();
    expect(seen).toEqual(["perdido", "ao-vivo"]);
    client.close();
  });

  it("asks for a fresh snapshot when the replay epoch changed", async () => {
    const client = await connect();
    await client.request("session.resume", { profile: "default", session_id: "s-welcome" });
    const gaps: string[] = [];
    client.onEvent((event) => {
      if (event.type === "session.replay_gap" && event.session_id) gaps.push(event.session_id);
    });
    client.close();
    await settle();
    await fetch(`${mock.url}/mock/epoch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: "default", session_id: "s-welcome", epoch: "epoch-2" }),
    });
    const jar = await passwordLogin(mock.url, "demo", "demo");
    const { ticket } = await mintGatewayTicket(mock.url, jar);
    await client.attach(dial(gatewayWebSocketUrl(mock.url), websocketProtocols(ticket)));
    expect(gaps).toContain("s-welcome");
    expect(client.cursor("s-welcome")).toBeUndefined();
    client.close();
  });

  it.each(["remote", "local"])("releases the socket on %s close before ready", async (side) => {
    const client = new HermesClient();
    const close = vi.fn();
    const lost = vi.fn();
    client.onClose(lost);
    const removed = vi.fn();
    const off = client.onClose(removed);
    off();
    const attaching = client.attach({
      send: vi.fn(),
      close,
      subscribe({ onClose }) {
        if (side === "remote") onClose({ code: 1006 });
      },
    });
    if (side === "local") client.close();
    await expect(attaching).rejects.toThrow("socket closed");
    expect(close).toHaveBeenCalledOnce();
    expect(lost).toHaveBeenCalledTimes(side === "remote" ? 1 : 0);
    expect(removed).not.toHaveBeenCalled();
  });

  const readyFrame = JSON.stringify({
    jsonrpc: "2.0",
    method: "event",
    params: { type: "gateway.ready" },
  });
  const frameSocket = () => ({
    subscribe: vi.fn<FrameSocket["subscribe"]>(),
    send: vi.fn<FrameSocket["send"]>(),
    close: vi.fn(),
  });

  it("negotiates batch clarify per connection and only for ordinary chat submits", async () => {
    const client = new HermesClient();
    const params = { session_id: "s1", text: "question" };
    for (const capability of [true, undefined, "true", false, true, null]) {
      const socket = frameSocket();
      const attaching = client.attach(socket);
      const [{ onFrame }] = socket.subscribe.mock.calls[0]!;
      socket.send.mockImplementation((frame) => {
        const { method, id } = JSON.parse(frame);
        const reply =
          method === "client.capabilities" && capability === null
            ? { error: { code: -32601, message: "unsupported" } }
            : { result: { canonical_clarify_batch: capability } };
        onFrame(JSON.stringify({ jsonrpc: "2.0", id, ...reply }));
      });
      onFrame(readyFrame);
      await attaching;
      await client.submitPrompt(params);
      await client.submitPrompt(params);
      await client.request("prompt.submit", { ...params, submission_id: "peer" });
      const frames = socket.send.mock.calls.map(([frame]) => JSON.parse(frame));
      expect(frames[0]).toMatchObject({
        method: "client.capabilities",
        params: { server_requests: true },
      });
      for (const frame of frames.slice(1, 3)) {
        expect(frame.method).toBe("prompt.submit");
        if (capability === true) expect(frame.params.clarify_batch).toBe(true);
        else expect(frame.params).not.toHaveProperty("clarify_batch");
      }
      expect(frames[3].params).not.toHaveProperty("clarify_batch");
    }
    client.close();
  });

  it("settles a batch on its last lock and ignores late changes", async () => {
    const client = await connect();
    const session_id = "s-files";
    try {
      await client.request("session.resume", { profile: "default", session_id });
      const request = vi.fn();
      client.onServerRequest(request);
      await client.submitPrompt({ session_id, text: "NEEDS_CLARIFY" });
      await expect.poll(() => request.mock.calls.length).toBe(1);
      const request_id = request.mock.calls[0]![0].id;
      const lock = (question_id: string, answer: string) =>
        client.request("clarify.lock", { request_id, question_id, answer });
      await expect(lock("tone", "Warm")).resolves.toEqual({
        status: "ok",
        remaining: ["sections", "q1"],
      });
      await expect(lock("sections", '["Process"]')).resolves.toEqual({
        status: "ok",
        remaining: ["q1"],
      });
      await expect(lock("q1", "Friday")).resolves.toEqual({ status: "ok", remaining: [] });
      await expect(lock("tone", "Direct")).resolves.toEqual({ status: "expired" });
    } finally {
      client.close();
    }
  });

  it("gets a per-question event instead of a batch when the turn omits clarify_batch", async () => {
    const client = await connect();
    const session_id = "s-welcome";
    try {
      await client.request("session.resume", { profile: "default", session_id });
      const received: string[] = [];
      client.onEvent((event) => {
        if (event.type === "clarify.request") received.push(event.type);
      });
      client.onServerRequest((request) => received.push(request.method));
      await client.request("prompt.submit", {
        session_id,
        text: "NEEDS_CLARIFY",
        submission_id: "unbatched",
      });
      await expect.poll(() => received.length).toBeGreaterThan(0);
      expect(received).toEqual(["clarify.request"]);
    } finally {
      client.close();
    }
  });

  it("only dispatches a live XMuse card.add once and refuses other plugin requests", async () => {
    const client = new HermesClient();
    const socket = frameSocket();
    const receive = vi.fn();
    client.onServerRequest(receive);
    const attaching = client.attach(socket);
    const [{ onFrame }] = socket.subscribe.mock.calls[0]!;
    const params = {
      session_id: "s1",
      plugin: "xmuse-vault-cards",
      name: "card.add",
      payload: { origin: "https://gogogo.xxx.xxx" },
    };
    const request = { jsonrpc: "2.0", id: "srq-1", method: "plugin.request", params };
    const reply = (result: unknown) => (frame: string) =>
      onFrame(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(frame).id, result }));
    socket.send.mockImplementationOnce(reply({}));
    onFrame(readyFrame);
    await attaching;
    const replay = { ...request, id: "srq-replay" };
    socket.send.mockImplementationOnce(reply({ open_requests: [replay] }));
    await client.request("session.resume", { session_id: "s1" });
    expect(receive).not.toHaveBeenCalled();
    socket.send.mockClear();
    onFrame(JSON.stringify(request));
    onFrame(JSON.stringify(request));
    expect(receive).toHaveBeenCalledExactlyOnceWith({
      id: "srq-1",
      method: "vault.entry",
      params: { session_id: "s1", origin: "https://gogogo.xxx.xxx" },
    });
    expect(socket.send).not.toHaveBeenCalled();
    for (const [index, bad] of [
      { plugin: "other" },
      { name: "card.read" },
      { session_id: "" },
      { payload: {} },
      { payload: { origin: 2 } },
      { payload: { origin: "https://*.xxx.xxx" } },
      { payload: { origin: "", password: "fixture" } },
    ].entries()) {
      const id = `bad-${index}`;
      onFrame(JSON.stringify({ ...request, id, params: { ...params, ...bad } }));
      expect(JSON.parse(socket.send.mock.calls[index]![0])).toMatchObject({
        id,
        error: { code: -32601 },
      });
    }
    onFrame(JSON.stringify({ ...request, id: "forged", method: "vault.entry" }));
    expect(JSON.parse(socket.send.mock.calls.at(-1)![0])).toMatchObject({
      id: "forged",
      error: { code: -32601 },
    });
    expect(receive).toHaveBeenCalledOnce();
    client.close();
  });

  it("keeps a ready replacement usable past both handshake deadlines", async () => {
    vi.useFakeTimers();
    const client = new HermesClient();
    const old = frameSocket();
    const current = frameSocket();
    try {
      const first = client.attach(old);
      const second = client.attach(current);
      await expect(first).rejects.toThrow("socket replaced");
      expect(old.close).toHaveBeenCalledOnce();
      const [handlers] = current.subscribe.mock.calls[0]!;
      current.send.mockImplementation((text) => {
        handlers.onFrame(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(text).id, result: "ok" }));
      });
      handlers.onFrame(readyFrame);
      await second;
      vi.advanceTimersByTime(10_000);
      expect(current.close).not.toHaveBeenCalled();
      await expect(client.request("gateway.ping")).resolves.toBe("ok");
    } finally {
      client.close();
      vi.useRealTimers();
    }
  });

  it("closes a timed-out handshake and ignores late ready and close events", async () => {
    vi.useFakeTimers();
    const client = new HermesClient();
    const lost = vi.fn();
    const events = vi.fn();
    client.onClose(lost);
    client.onEvent(events);
    const socket = frameSocket();
    try {
      const attaching = client.attach(socket);
      const [handlers] = socket.subscribe.mock.calls[0]!;
      vi.advanceTimersByTime(10_000);
      await expect(attaching).rejects.toThrow("timed out waiting for gateway.ready");
      expect(socket.close).toHaveBeenCalledOnce();
      handlers.onFrame(readyFrame);
      handlers.onClose({ code: 1006 });
      expect(events).not.toHaveBeenCalled();
      expect(lost).not.toHaveBeenCalled();
      expect(socket.send).not.toHaveBeenCalled();
    } finally {
      client.close();
      vi.useRealTimers();
    }
  });

  it("rejects an attachment lost during replay", async () => {
    const client = await connect();
    await client.request("session.resume", { profile: "default", session_id: "s-budget" });
    client.close();
    await fetch(`${mock.url}/mock/hold`, { method: "POST" });
    try {
      const jar = await passwordLogin(mock.url, "demo", "demo");
      const { ticket } = await mintGatewayTicket(mock.url, jar);
      const start = mock.state.calls.length;
      const socket = dial(gatewayWebSocketUrl(mock.url), websocketProtocols(ticket));
      const attaching = client.attach(socket);
      await expect
        .poll(() =>
          mock.state.calls.slice(start).some((call) => call.method === "session.events.since"),
        )
        .toBe(true);
      socket.close();
      await expect(attaching).rejects.toThrow("socket closed");
    } finally {
      client.close();
      await fetch(`${mock.url}/mock/release`, { method: "POST" });
    }
  });
});
