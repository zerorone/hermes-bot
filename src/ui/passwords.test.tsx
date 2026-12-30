/**
 * @vitest-environment happy-dom
 * @vitest-environment-options {"url": "http://127.0.0.1:18761/"}
 */
import { act } from "react";
import { createRoot, type Root as ReactRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startMock } from "../../mock/gateway.mjs";
import { translate } from "../i18n";
import { BotAccess } from "./bot-access";
import { Root } from "./root";
import { installOverlayEscape, resetOverlayState } from "./overlays";
import { carryPreviewSignIn } from "../gateways";

const PORT = 18761;

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let host: HTMLDivElement;

function find(testId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

function get(testId: string): HTMLElement {
  const node = find(testId);
  if (!node) throw new Error(`missing [data-testid="${testId}"]`);
  return node;
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 5000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
  }
}

async function click(node: HTMLElement) {
  await act(async () => {
    node.click();
  });
}

async function submit(testId: string) {
  await act(async () => {
    get(testId).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

async function type(testId: string, value: string) {
  const input = get(testId);
  const proto = Object.getPrototypeOf(input);
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
    input.dispatchEvent(
      new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }),
    );
  });
}

const listText = () => find("passwords-list")?.textContent ?? "";
const botName = () => find("bot-default")?.textContent ?? "";

async function openPasswords() {
  await click(get("account-menu"));
  await click(get("account-settings"));
  await waitFor(() => find("settings-access") !== null, "the Settings row");
  await click(get("settings-access"));
  await waitFor(() => find("settings-access-panel") !== null, "the Access tab");
  await waitFor(() => find("passwords") !== null, "the section");
}

const accessText = () => find("settings-access-panel")?.textContent ?? "";

it("keeps a login draft when the gateway label arrives and clears it on disconnect or bot change", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const request = vi.fn().mockResolvedValue({});
  const unused = vi.fn();
  const render = (gatewayName: string, connected = true, profile = "default") =>
    act(async () =>
      root.render(
        <BotAccess
          t={(key) => translate("en", key)}
          profile={profile}
          botName={profile}
          access={{ request, connected, gatewayName }}
          keys={{ list: async () => ({ rows: [], names: [] }), save: unused, remove: unused }}
          mcp={{
            list: unused,
            toggle: unused,
            test: unused,
            add: unused,
            remove: unused,
            startAuth: unused,
            readAuth: unused,
            cancelAuth: unused,
          }}
          servers={null}
          onServers={unused}
        />,
      ),
    );
  try {
    await render("host.example");
    await click(get("passwords-add"));
    await type("passwords-label", "Draft");
    await render("Home");
    expect((find("passwords-label") as HTMLInputElement | null)?.value).toBe("Draft");
    expect(get("passwords-form").textContent).toContain("Home");
    expect(request.mock.calls.filter(([method]) => method === "vault.list")).toHaveLength(1);
    await render("Home", false);
    expect(find("passwords-form")).toBeNull();
    expect(find("passwords-offline")).not.toBeNull();
    await render("Home");
    await click(get("passwords-add"));
    expect((get("passwords-label") as HTMLInputElement).value).toBe("");
    await type("passwords-label", "Another draft");
    await render("Home", true, "other");
    expect(find("passwords-form")).toBeNull();
    expect(find("passwords-list")).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

describe("Passwords & Logins", () => {
  let mock: Awaited<ReturnType<typeof startMock>>;
  let root: ReactRoot;

  beforeEach(async () => {
    localStorage.clear();
    resetOverlayState();
    installOverlayEscape();
    delete process.env.HERMES_MOCK_NO_VAULT;
    mock = await startMock({ port: PORT });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(<Root />));
    await waitFor(() => find("demo-login") !== null, "the sign-in form");
    await click(get("demo-login"));
    await waitFor(() => botName().includes("Hermes"), "the host's bots");
  });

  afterEach(async () => {
    delete process.env.HERMES_MOCK_NO_VAULT;
    // Sign out first, so the app is not still dialing when the mock closes.
    const account = find("account-menu");
    if (account) {
      await click(account);
      await click(get("logout"));
      if (find("confirm-logout")) await submit("confirm-logout");
      await waitFor(() => find("demo-login") !== null, "sign-out");
    }
    carryPreviewSignIn(null);
    await act(async () => root.unmount());
    host.remove();
    document.body.innerHTML = "";
    await mock.close();
  });

  it("explains immediate and pending changes across the Chinese bot tabs", async () => {
    await click(get("account-menu"));
    await click(get("account-settings"));
    await click(get("settings-open-general"));
    await click(get("settings").querySelector('[data-value="zh-CN"]')!);
    await click(get("settings-close"));
    await openPasswords();
    expect(get("settings-profile").textContent).toBe("资料");
    expect(get("settings-access").textContent).toBe("访问权限");
    expect(get("edit-save-mode").textContent).toContain("开关立即生效");
    expect(get("edit-save-mode").textContent).toContain("表单");
    await click(get("settings-profile"));
    await type("edit-bot-description", "My draft");
    expect(get("edit-save-mode").textContent).toContain("保存后生效");
    await click(get("settings-tools"));
    expect(get("edit-save-mode").textContent).toContain("资料尚未保存");
    await waitFor(() => !!find("toolset-providers-web"), "the web action");
    await click(get("toolset-providers-web"));
    await waitFor(() => !!find("provider-key-BRAVE_API_KEY"), "the provider key form");
    await type("provider-key-BRAVE_API_KEY", "draft");
    expect(get("edit-save-mode").textContent).toContain("保存密钥");
    expect(get("edit-save-mode").textContent).toContain("资料尚未保存");
    await click(get("panel-back"));
    expect(get("confirm-discard").textContent).toContain("资料");
    expect(get("confirm-discard").textContent).toContain("密钥尚未保存");
    await click(get("keep-editing"));
    await waitFor(() => !!find("provider-save-web-Brave Search"), "the provider save button");
    await click(get("provider-save-web-Brave Search"));
    await waitFor(() => !!find("provider-key-set-BRAVE_API_KEY"), "the saved provider key");
    expect(get("edit-save-mode").textContent).not.toContain("保存密钥");
    expect(get("edit-save-mode").textContent).toContain("资料尚未保存");
    await click(get("settings-profile"));
    expect((get("edit-bot-description") as HTMLTextAreaElement).value).toBe("My draft");
  });

  it("masks an account even in its label and opens metadata without another vault call", async () => {
    const item = mock.state.vault.default[0];
    item.label = "Work DEMO@example.com";
    await openPasswords();
    await waitFor(() => find("passwords-item-vault_github") !== null, "the saved login");
    const row = get("passwords-item-vault_github");
    expect(row.outerHTML.toLowerCase()).not.toContain("demo@example.com");
    expect(row).toBeInstanceOf(HTMLButtonElement);
    expect(row.querySelector("strong")?.textContent).toBe("github.com");
    expect(row.textContent).toContain("•••");
    expect(row.textContent).toContain("2FA");
    const calls = () => mock.state.calls.filter((call) => call.method.startsWith("vault."));
    const before = calls();
    await click(row);
    const detail = get("passwords-detail");
    expect(document.activeElement).toBe(get("passwords-detail-back"));
    expect(get("panel-back").closest("[hidden]")).not.toBeNull();
    expect(detail.textContent).toContain("demo@example.com");
    expect(detail.textContent).toContain("Hermes vault");
    expect(detail.querySelector("input")).toBeNull();
    expect(find("passwords-list")).toBeNull();
    await click(get("passwords-edit-vault_github"));
    expect((get("passwords-otp") as HTMLInputElement).value).toBe("");
    await click(get("passwords-form-close"));
    await click(get("passwords-remove-vault_github"));
    await click(get("passwords-confirm-remove").querySelector("button[type=button]")!);
    expect(find("passwords-confirm-remove")).toBeNull();
    expect(find("passwords-detail")).not.toBeNull();
    await click(get("passwords-detail-back"));
    expect(listText()).toContain("github.com");
    expect(document.activeElement).toBe(get("passwords-item-vault_github"));
    expect(calls()).toEqual(before);
  });

  it("masks usernames starting with @ and short names even with a malformed origin", async () => {
    const item = mock.state.vault.default[1];
    item.identifier = "@alice";
    item.label = "Work @ALICE";
    mock.state.vault.default.push({ ...item, id: "malformed", origin: "@alice" });
    mock.state.vault.default.push({
      ...item,
      id: "short",
      identifier: "xy",
      origin: "@xy",
      label: "XY",
    });
    await openPasswords();
    await waitFor(() => !!find("passwords-item-short"), "the saved logins");
    expect(listText().toLowerCase()).not.toContain("alice");
    expect(get("passwords-item-short").textContent?.toLowerCase()).not.toContain("xy");
    expect(get("passwords-item-short").textContent).toContain("•••");
  });

  it("keeps distinct hosts containing the username but hides labels that repeat it", async () => {
    const item = mock.state.vault.default[1];
    item.identifier = "dev";
    item.label = "Work DEV";
    item.origin = "https://dev.example.com";
    mock.state.vault.default.push({ ...item, id: "other", origin: "https://dev.example.org" });
    await openPasswords();
    await waitFor(() => !!find("passwords-item-other"), "both sites");
    expect(get("passwords-item-vault_mercado").querySelector("strong")?.textContent).toBe(
      "dev.example.com",
    );
    expect(get("passwords-item-other").querySelector("strong")?.textContent).toBe(
      "dev.example.org",
    );
    expect(listText()).not.toContain("Work DEV");
  });

  it("distinguishes same-site accounts with overlapping masks and keeps the search on Back", async () => {
    for (const name of ["dawn", "dana", "dora"]) {
      const identifier = name + "@example.com";
      mock.state.vault.default.push({
        ...mock.state.vault.default[0],
        id: name,
        label: identifier,
        identifier,
      });
    }
    await openPasswords();
    await waitFor(() => !!find("passwords-search"), "the search field");
    await type("passwords-search", "github");
    expect(get("passwords-item-dawn").textContent).not.toBe(get("passwords-item-dana").textContent);
    expect(get("passwords-item-dora").textContent).not.toBe(get("passwords-item-dana").textContent);
    expect(listText()).not.toContain("dana@example.com");
    await click(get("passwords-item-dana"));
    expect(get("passwords-detail").textContent).toContain("dana@example.com");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect((get("passwords-search") as HTMLInputElement).value).toBe("github");
    expect(find("passwords-item-vault_mercado")).toBeNull();
  });

  it("lists, adds, edits and removes the open bot's logins without a password coming back", async () => {
    await openPasswords();
    await waitFor(() => listText().includes("GitHub"), "the saved logins");
    expect(accessText()).toContain("Este computador");
    expect(listText()).toContain("github.com");
    expect(listText()).not.toContain("demo@example.com");
    expect(listText()).toContain("2FA");
    const listCall = mock.state.calls.find((call) => call.method === "vault.list");
    expect(listCall?.params.profile).toBe("default");

    await click(get("passwords-add"));
    await waitFor(() => find("passwords-form") !== null, "the add form");
    await submit("passwords-form");
    expect(get("passwords-form-error").textContent).toContain("github.com");

    await type("passwords-origin", "gitlab.com/users/sign_in");
    await type("passwords-identifier", "me@example.com");
    await type("passwords-password", "hunter2-secret");
    await submit("passwords-form");
    await waitFor(() => listText().includes("gitlab.com"), "the new login");
    expect(listText()).not.toContain("me@example.com");
    const added = mock.state.vault.default.find((item) => item.origin === "https://gitlab.com");
    expect(added?.label).toBe("gitlab.com");
    expect(mock.state.vaultSecrets.get(added!.id)?.password).toBe("hunter2-secret");
    expect(document.body.innerHTML).not.toContain("hunter2-secret");

    await click(get(`passwords-item-${added!.id}`));
    expect(get("passwords-detail").textContent).toContain("me@example.com");
    expect(document.body.innerHTML).not.toContain("hunter2-secret");
    await click(get(`passwords-edit-${added!.id}`));
    await waitFor(() => find("passwords-form") !== null, "the edit form");
    expect((get("passwords-password") as HTMLInputElement).value).toBe("");
    await type("passwords-label", "GitLab");
    await submit("passwords-form");
    await waitFor(() => listText().includes("GitLab"), "the renamed login");
    const update = mock.state.calls.find((call) => call.method === "vault.update");
    expect(update?.params.secret).toEqual({
      identifier_type: "email",
      identifier: "me@example.com",
    });
    expect(mock.state.vaultSecrets.get(added!.id)?.password).toBe("hunter2-secret");

    await click(get(`passwords-item-${added!.id}`));
    await click(get(`passwords-remove-${added!.id}`));
    await waitFor(() => find("passwords-confirm-remove") !== null, "the confirmation");
    await submit("passwords-confirm-remove");
    await waitFor(
      () => listText().includes("GitHub") && !listText().includes("GitLab"),
      "the removal",
    );
    expect(mock.state.vault.default.some((item) => item.id === added!.id)).toBe(false);
  });

  it("works on the bot that is open", async () => {
    await openPasswords();
    await waitFor(() => !!find("passwords-item-vault_github"), "the first bot's login");
    await click(get("passwords-item-vault_github"));
    await click(get("passwords-remove-vault_github"));
    await click(get("bot-pesquisa"));
    await waitFor(() => get("bot-pesquisa").className.includes("selected"), "the other bot");
    expect(find("passwords-detail")).toBeNull();
    expect(find("passwords-confirm-remove")).toBeNull();
    expect(mock.state.calls.some((call) => call.method === "vault.remove")).toBe(false);
    await openPasswords();
    await waitFor(() => find("passwords-empty") !== null, "the other bot's empty vault");
    expect(find("passwords-bot")).toBeNull();
    expect(
      mock.state.calls.some(
        (call) => call.method === "vault.list" && call.params.profile === "pesquisa",
      ),
    ).toBe(true);
  });

  it("unlocks a password manager on the gateway and shows its logins as read-only", async () => {
    await openPasswords();
    await waitFor(() => find("passwords-manager-onepassword") !== null, "the manager row");
    expect(find("passwords-manager-bitwarden")).toBeNull();
    await click(get("passwords-unlock-onepassword"));
    await type("passwords-master", "wrong");
    await submit("passwords-unlock-form");
    await waitFor(() => find("passwords-unlock-error") !== null, "the refusal");
    expect(get("passwords-unlock-error").textContent).toContain("Wrong master password");

    await type("passwords-master", "demo");
    await submit("passwords-unlock-form");
    await waitFor(() => listText().includes("Netflix"), "the manager's logins");
    expect(get("passwords-item-op_netflix").textContent).toContain("1Password");
    expect(get("passwords-manager-onepassword").textContent).toContain("Unlocked");
    await click(get("passwords-item-op_netflix"));
    expect(get("passwords-detail").textContent).toContain("Managed in 1Password");
    expect(find("passwords-edit-op_netflix")).toBeNull();
    expect(find("passwords-remove-op_netflix")).toBeNull();
  });

  it("shows the logins of the gateway that is open", async () => {
    await click(get("account-menu"));
    await waitFor(() => find("account-gateway-homelab") !== null, "the gateway in the menu");
    await click(get("account-gateway-homelab"));
    // The mock's default bot has delegated work running, so the switch asks first.
    await waitFor(() => find("confirm-switch-gateway") !== null, "the busy confirmation");
    await submit("confirm-switch-gateway");
    await waitFor(() => botName().includes("Atlas"), "the relayed gateway's bots");
    await openPasswords();
    await waitFor(() => find("passwords-empty") !== null, "Homelab's own, empty vault");
    expect(accessText()).toContain("Homelab");
    expect(find("passwords-managers")).toBeNull();
  });

  it("says so when the gateway has no Passwords & Logins", async () => {
    process.env.HERMES_MOCK_NO_VAULT = "1";
    await openPasswords();
    await waitFor(() => find("passwords-unsupported") !== null, "the notice");
    expect(find("passwords-add")).toBeNull();
  });
});
