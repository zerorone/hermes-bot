import { expect, it, vi } from "vitest";
import WS from "ws";
import { startMock } from "../../mock/gateway.mjs";
import { HermesClient } from "../protocol/client";
import { openBrowserGateway, renameProfileOnServer, sideCall } from "./link";

it("keeps the latest browser target when a readable-cookie login finishes late", async () => {
  // Node exposes Set-Cookie here. This checks request ownership, not browser CORS.
  const a = await startMock();
  const b = await startMock();
  const current = new HermesClient(2000);
  const stale = new HermesClient(2000);
  const requests: string[] = [];
  const send = globalThis.fetch;
  let release!: () => void;
  let received!: () => void;
  const paused = new Promise<void>((resolve) => {
    received = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.stubGlobal("WebSocket", WS);
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const response = await send(input, init);
    if (url.origin === a.url && url.pathname === "/auth/password-login") {
      received();
      await wait;
    }
    if (url.pathname.endsWith("socket-ticket") || init?.method === "PATCH") {
      const host = url.origin === a.url ? "A" : "B";
      requests.push(
        `${host} ${init?.method} ${url.pathname} ${init?.credentials} ${response.status}`,
      );
    }
    return response;
  });
  try {
    const first = openBrowserGateway(a.url, "demo", "demo");
    await paused;
    await current.attach(await openBrowserGateway(b.url, "demo", "demo"));
    release();
    try {
      await stale.attach(await first);
    } catch (error) {
      expect(error).toMatchObject({ code: "cancelled" });
    }
    stale.close();
    await renameProfileOnServer("default", "current");
    expect(requests).toEqual([
      "B POST /api/webapp/socket-ticket omit 200",
      "B PATCH /api/profiles/default omit 200",
    ]);
  } finally {
    release();
    current.close();
    stale.close();
    spy.mockRestore();
    vi.unstubAllGlobals();
    await Promise.all([a.close(), b.close()]);
  }
});

it("aborts the in-flight password fetch when another login starts", async () => {
  const host = await startMock();
  const send = globalThis.fetch;
  let aborted = false;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (input, init) => {
    try {
      return await send(input, init);
    } catch (error) {
      aborted = error instanceof Error && error.name === "AbortError";
      throw error;
    }
  });
  try {
    const [first, second] = await Promise.allSettled([
      openBrowserGateway(host.url, "demo", "wrong"),
      openBrowserGateway(host.url, "demo", "wrong"),
    ]);
    expect(aborted).toBe(true);
    expect(first).toMatchObject({ status: "rejected", reason: { code: "cancelled" } });
    expect(second).toMatchObject({ status: "rejected", reason: { code: "invalid_credentials" } });
    await expect(renameProfileOnServer("default", "unexpected")).rejects.toMatchObject({
      code: "unauthorized",
    });
  } finally {
    spy.mockRestore();
    await host.close();
  }
});

it.each(["login", "side call"])("discards a late %s ticket before dialing", async (kind) => {
  const a = await startMock();
  const b = await startMock();
  const current = new HermesClient(2000);
  const stale = new HermesClient(2000);
  vi.stubGlobal("WebSocket", WS);
  const send = globalThis.fetch;
  let paused = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const spy = vi.spyOn(globalThis, "fetch");
  try {
    if (kind === "side call") await stale.attach(await openBrowserGateway(a.url, "demo", "demo"));
    spy.mockImplementation(async (input, init) => {
      const response = await send(input, init);
      const url = new URL(String(input));
      if (url.origin === a.url && url.pathname.endsWith("socket-ticket")) {
        const read = response.json.bind(response);
        vi.spyOn(response, "json").mockImplementation(async () => {
          const body = await read();
          paused = true;
          await gate;
          return body;
        });
      }
      return response;
    });
    const late =
      kind === "login"
        ? openBrowserGateway(a.url, "demo", "demo").then((socket) => stale.attach(socket))
        : sideCall("", "profiles.list", {});
    await vi.waitFor(() => expect(paused).toBe(true));
    await current.attach(await openBrowserGateway(b.url, "demo", "demo"));
    release();
    await expect(late).rejects.toMatchObject({ code: "cancelled" });
    await expect(sideCall("", "profiles.list", {})).resolves.toHaveProperty("profiles");
  } finally {
    release();
    spy.mockRestore();
    current.close();
    stale.close();
    vi.unstubAllGlobals();
    await Promise.all([a.close(), b.close()]);
  }
});
