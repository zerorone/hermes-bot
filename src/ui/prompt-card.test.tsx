/**
 * @vitest-environment happy-dom
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShownPrompt } from "../chat/clarify";
import { translate, type Locale, type MessageKey } from "../i18n";
import { PromptCard } from "./prompt-card";
import { resetOverlayState } from "./overlays";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const answers: unknown[] = [];

function shown(method: string, params: Record<string, unknown> = {}): ShownPrompt {
  return { request: { id: "req-1", method, params }, status: "open", locked: {} };
}

function tOf(locale: Locale) {
  return (key: MessageKey) => translate(locale, key);
}

async function type(node: HTMLElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(node, value);
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function click(node: HTMLElement) {
  await act(async () => {
    node.click();
  });
}

function field(testId: string): HTMLInputElement {
  const node = document.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`);
  if (!node) throw new Error(`missing [data-testid="${testId}"]`);
  return node;
}

function buttonNamed(label: string, scope: ParentNode = document): HTMLButtonElement {
  const node = [...scope.querySelectorAll("button")].find((item) => item.textContent === label);
  if (!(node instanceof HTMLButtonElement)) throw new Error(`missing button ${label}`);
  return node;
}

describe("secure prompt windows", () => {
  let host: HTMLDivElement;
  let root: Root;
  const lock = vi.fn();

  beforeEach(() => {
    answers.length = 0;
    lock.mockClear();
    resetOverlayState();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    document.body.innerHTML = "";
    resetOverlayState();
  });

  async function render(prompt: ShownPrompt, locale: Locale = "en") {
    // A fresh mount: the window answers once, and the ref must not carry over.
    await act(async () => {
      root.render(null);
    });
    await act(async () => {
      root.render(
        <PromptCard
          t={tOf(locale)}
          prompt={prompt}
          onLock={lock}
          onAnswer={(_id, result) => {
            answers.push(result);
          }}
        />,
      );
    });
  }

  function vaultEntry(origin = "") {
    return shown("vault.entry", { session_id: "s1", origin });
  }

  it("keeps multi-select editable until submit and shows every choice after answering", async () => {
    const prompt = shown("clarify", {
      questions: [
        { qid: "q", question: "Which?", choices: ["A", "B", "C", "B, C"], multi_select: true },
      ],
    });
    await render(prompt);
    await click(buttonNamed("A"));
    await click(buttonNamed("B"));
    await click(buttonNamed("A"));
    await click(buttonNamed("C"));
    expect(lock).not.toHaveBeenCalled();
    expect(answers).toHaveLength(0);
    await click(buttonNamed("Submit"));
    expect(answers).toEqual([{ answers: { q: '["B","C"]' }, outcome: "submitted" }]);
    await render({ ...prompt, status: "answered", locked: { q: '["B","C"]' } });
    const choices = ["A", "B", "C", "B, C"].map((label) => buttonNamed(label));
    expect(choices.map((button) => button.getAttribute("aria-pressed"))).toEqual([
      "false",
      "true",
      "true",
      "false",
    ]);
    expect(choices.every((button) => button.matches(":disabled"))).toBe(true);
    expect(choices[1].querySelector("svg")).not.toBeNull();
    await render(prompt);
    await click(buttonNamed("B, C"));
    await click(buttonNamed("Submit"));
    expect(answers[1]).toEqual({ answers: { q: '["B, C"]' }, outcome: "submitted" });
    for (const q of ['["B, C"]', "B, C"]) {
      await render({ ...prompt, status: "answered", locked: { q } });
      expect(buttonNamed("B, C").getAttribute("aria-pressed")).toBe("true");
      expect(buttonNamed("B").getAttribute("aria-pressed")).toBe("false");
    }
  });

  it("keeps a typed multi answer intact and leaves an unanswered question null", async () => {
    const prompt = shown("clarify", {
      questions: [
        { qid: "q", question: "Which?", choices: ["B", "C"], multi_select: true },
        { qid: "skip", question: "Anything else?", multi_select: true },
      ],
    });
    await render(prompt);
    await click(buttonNamed("B"));
    await type(host.querySelector("input")!, "B, C");
    expect(buttonNamed("B").getAttribute("aria-pressed")).toBe("false");
    await click(buttonNamed("Submit"));
    expect(answers).toEqual([{ answers: { q: '["B, C"]', skip: null }, outcome: "submitted" }]);
    for (const q of ['["B, C"]', "B, C"]) {
      await render({ ...prompt, status: "answered", locked: { q, skip: null } });
      expect(host.querySelector("fieldset p")?.textContent).toBe("B, C");
      expect(host.querySelector('[aria-pressed="true"]')).toBeNull();
    }
  });

  it("replaces free text when a multi-select choice is picked last", async () => {
    await render(
      shown("clarify", {
        questions: [{ qid: "q", question: "Which?", choices: ["A", "B"], multi_select: true }],
      }),
    );
    const input = host.querySelector("input")!;
    await type(input, "Other");
    await click(buttonNamed("B"));
    expect(input.value).toBe("");
    expect(buttonNamed("B").getAttribute("aria-pressed")).toBe("true");
    await click(buttonNamed("Submit"));
    expect(answers).toEqual([{ answers: { q: '["B"]' }, outcome: "submitted" }]);
  });

  const batch = shown("clarify", {
    questions: [
      { qid: "first", question: "First?", choices: ["A", "B"] },
      { qid: "next", question: "Next?", choices: ["C", "D"] },
    ],
  });

  it("only cancels when a preset is rewritten and the batch is skipped", async () => {
    await render(batch);
    await click(buttonNamed("A"));
    await type(host.querySelector("input")!, "Revised");
    expect(answers).toEqual([]);
    await click(buttonNamed("Skip"));
    expect(answers).toEqual([{ outcome: "cancelled" }]);
    expect(lock).not.toHaveBeenCalled();
  });

  it("keeps two windows answering different questions on the same request independent", async () => {
    const onAnswer = vi.fn();
    const props = { t: tOf("en"), prompt: batch, onLock: lock, onAnswer };
    await act(async () => {
      root.render(
        <>
          <PromptCard {...props} />
          <PromptCard {...props} />
        </>,
      );
    });
    const [left, right] = host.querySelectorAll("article");
    await click(buttonNamed("A", left));
    await click(buttonNamed("C", right));
    expect(buttonNamed("C", left).getAttribute("aria-pressed")).toBe("false");
    expect(buttonNamed("A", right).getAttribute("aria-pressed")).toBe("false");
    expect(lock).not.toHaveBeenCalled();
    expect(onAnswer).not.toHaveBeenCalled();
    await click(buttonNamed("Submit", right));
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith("req-1", {
      answers: { first: null, next: "C" },
      outcome: "submitted",
    });
  });

  it("submits only the final batch edits and preserves existing server locks", async () => {
    await render(batch);
    await click(buttonNamed("A"));
    const [first, next] = host.querySelectorAll("input");
    await type(first!, "Revised");
    expect(buttonNamed("A").getAttribute("aria-pressed")).toBe("false");
    await click(buttonNamed("C"));
    await type(next!, "Other");
    expect(buttonNamed("C").getAttribute("aria-pressed")).toBe("false");
    await click(buttonNamed("D"));
    expect(next!.value).toBe("");
    expect(lock).not.toHaveBeenCalled();
    expect(answers).toEqual([]);
    await click(buttonNamed("Submit"));
    expect(answers).toEqual([{ answers: { first: "Revised", next: "D" }, outcome: "submitted" }]);

    await render({ ...batch, locked: { next: "C" } });
    expect(buttonNamed("C").disabled).toBe(true);
    await click(buttonNamed("B"));
    await type(host.querySelector("input")!, "Different");
    expect(buttonNamed("B").getAttribute("aria-pressed")).toBe("false");
    expect(lock).not.toHaveBeenCalled();
    await click(buttonNamed("Submit"));
    expect(answers[1]).toEqual({
      answers: { first: "Different", next: "C" },
      outcome: "submitted",
    });
  });

  it("still locks a single choice, keeps free answers and expires without submitting", async () => {
    const prompt = shown("clarify", {
      questions: [{ qid: "q", question: "Which?", choices: ["One", "Two"] }],
    });
    await render(prompt);
    await click(buttonNamed("One"));
    expect(lock).toHaveBeenCalledExactlyOnceWith("req-1", "q", "One");
    expect(answers).toEqual([{ answers: { q: "One" }, outcome: "submitted" }]);
    await render({ ...prompt, status: "answered", locked: { q: "Three" } });
    expect(host.textContent).toContain("Three");
    expect(buttonNamed("Two").getAttribute("aria-pressed")).toBe("false");
    await render({ ...prompt, status: "expired" });
    expect(host.textContent).toContain("This question expired");
    expect(host.querySelector("button[type=submit]")).toBeNull();
  });

  it("edits a prefilled site and rejects invalid origins without submitting", async () => {
    await render(vaultEntry("https://gogogo.xxx.xxx"), "zh-CN");
    await click(buttonNamed("添加"));
    expect(document.querySelector("h2")?.textContent).toBe("保存登录信息");
    const site = field("vault-entry-site");
    expect(site.tagName).toBe("INPUT");
    expect(site.type).toBe("text");
    expect(site.getAttribute("inputmode")).toBe("url");
    expect(site.readOnly).toBe(false);
    expect(site.value).toBe("https://gogogo.xxx.xxx");
    const status = () =>
      document.querySelector("[data-testid=vault-entry-origin-status]")?.textContent ?? "";
    expect(status()).toContain("https://gogogo.xxx.xxx");
    expect(field("vault-entry-name")).toBeTruthy();
    expect(document.body.textContent).toContain("名称会显示在列表");
    expect(document.body.textContent).toContain("网站");
    expect(document.body.textContent).toContain("登录信息");

    await type(site, "GoGo.xxx.xxx:8443/login");
    expect(site.value).toBe("GoGo.xxx.xxx:8443/login");
    expect(status()).toContain("https://gogo.xxx.xxx:8443");

    await type(field("vault-entry-username"), "u");
    await type(field("vault-entry-password"), "p");
    const consent = document.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    const save = field("vault-entry-save");
    const invalid = "请输入 http 或 https 网址，不含用户名、密码或通配符";
    for (const text of ["*.xxx.xxx", "https://user:pass@example.com", "记事的网站"]) {
      await type(site, text);
      expect(site.value).toBe(text);
      expect(status()).toBe(invalid);
      expect(save.disabled).toBe(true);
      await click(consent);
      expect(save.disabled).toBe(true);
      await act(async () => {
        save.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
    }
    await type(site, "");
    expect(status()).toBe("");
    expect(save.disabled).toBe(true);
    expect(answers).toEqual([]);
  });

  it("submits normalized origins for IDN, port and path input", async () => {
    for (const [input, expected] of [
      ["GoGo.xxx.xxx:8443/login", "https://gogo.xxx.xxx:8443"],
      ["https://例子.测试/path?q=1", "https://xn--fsqu00a.xn--0zwm56d"],
    ]) {
      answers.length = 0;
      await render(vaultEntry(), "zh-CN");
      await click(buttonNamed("添加"));
      await type(field("vault-entry-site"), input);
      await type(field("vault-entry-username"), "u");
      await type(field("vault-entry-password"), "p");
      expect(document.querySelector("[data-testid=vault-entry-origin-status]")?.textContent).toBe(
        `将保存为 ${expected}`,
      );
      await click(document.querySelector<HTMLInputElement>("input[type=checkbox]")!);
      await click(field("vault-entry-save"));
      expect(answers).toEqual([
        { ok: true, value: { origin: expected, username: "u", password: "p" } },
      ]);
    }
  });

  it("binds consent to the origin and requires confirming a changed prefilled site", async () => {
    await render(vaultEntry("https://a.example"), "zh-CN");
    await click(buttonNamed("添加"));
    const site = field("vault-entry-site");
    const consent = document.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    const save = field("vault-entry-save");
    await type(field("vault-entry-username"), "u");
    await type(field("vault-entry-password"), "p");
    expect(consent.checked).toBe(true);
    expect(save.disabled).toBe(false);

    await type(site, "https://b.example");
    expect(consent.checked).toBe(false);
    expect(save.disabled).toBe(true);
    await click(consent);
    expect(consent.checked).toBe(true);
    expect(save.disabled).toBe(false);
    await type(site, "https://a.example");
    expect(consent.checked).toBe(false);
    expect(save.disabled).toBe(true);
    await click(consent);
    await click(save);
    expect(answers).toEqual([
      { ok: true, value: { origin: "https://a.example", username: "u", password: "p" } },
    ]);
  });

  it("sends replaces_origin only when a changed prefilled site was confirmed again", async () => {
    await render(vaultEntry("https://a.example"), "zh-CN");
    await click(buttonNamed("添加"));
    await type(field("vault-entry-site"), "https://b.example");
    await type(field("vault-entry-username"), "u");
    await type(field("vault-entry-password"), "p");
    const consent = document.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    const save = field("vault-entry-save");
    expect(save.disabled).toBe(true);
    await click(consent);
    await click(save);
    expect(answers).toEqual([
      {
        ok: true,
        value: {
          origin: "https://b.example",
          username: "u",
          password: "p",
          replaces_origin: "https://a.example",
        },
      },
    ]);
  });

  it("restores saving when an invalid edit returns to the confirmed prefilled site", async () => {
    await render(vaultEntry("https://a.example"), "zh-CN");
    await click(buttonNamed("添加"));
    const site = field("vault-entry-site");
    const consent = document.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    const save = field("vault-entry-save");
    await type(field("vault-entry-username"), "u");
    await type(field("vault-entry-password"), "p");
    expect(save.disabled).toBe(false);
    for (const bad of ["*.xxx.xxx", ""]) {
      await type(site, bad);
      expect(consent.checked).toBe(false);
      expect(save.disabled).toBe(true);
      await type(site, "https://a.example");
      expect(consent.checked).toBe(true);
      expect(save.disabled).toBe(false);
    }
    await click(save);
    expect(answers).toEqual([
      { ok: true, value: { origin: "https://a.example", username: "u", password: "p" } },
    ]);
  });

  it("starts unconfirmed for an empty prefill and unchecks after each origin change", async () => {
    await render(vaultEntry(), "zh-CN");
    await click(buttonNamed("添加"));
    const site = field("vault-entry-site");
    const consent = document.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    const save = field("vault-entry-save");
    expect(consent.checked).toBe(true);
    await type(field("vault-entry-username"), "u");
    await type(field("vault-entry-password"), "p");
    await type(site, "https://a.example");
    expect(consent.checked).toBe(false);
    expect(save.disabled).toBe(true);
    await click(consent);
    expect(save.disabled).toBe(false);
    await type(site, "https://b.example");
    expect(consent.checked).toBe(false);
    expect(save.disabled).toBe(true);
    await click(consent);
    await click(save);
    expect(answers).toEqual([
      { ok: true, value: { origin: "https://b.example", username: "u", password: "p" } },
    ]);
  });

  it("sends a trimmed alias only when it has content", async () => {
    await render(vaultEntry("https://a.example"), "zh-CN");
    await click(buttonNamed("添加"));
    await type(field("vault-entry-username"), "u");
    await type(field("vault-entry-password"), "p");
    await type(field("vault-entry-name"), "  Work login  ");
    await click(field("vault-entry-save"));
    expect(answers).toEqual([
      {
        ok: true,
        value: { origin: "https://a.example", username: "u", password: "p", name: "Work login" },
      },
    ]);

    answers.length = 0;
    await render(vaultEntry("https://a.example"), "zh-CN");
    await click(buttonNamed("添加"));
    await type(field("vault-entry-username"), "u");
    await type(field("vault-entry-password"), "p");
    await type(field("vault-entry-name"), "   ");
    await click(field("vault-entry-save"));
    expect(answers).toEqual([
      { ok: true, value: { origin: "https://a.example", username: "u", password: "p" } },
    ]);

    answers.length = 0;
    await render(vaultEntry("https://a.example"), "zh-CN");
    await click(buttonNamed("添加"));
    await type(field("vault-entry-username"), "u");
    await type(field("vault-entry-password"), "p");
    const save = field("vault-entry-save");
    await type(field("vault-entry-name"), "x".repeat(268));
    expect(save.disabled).toBe(true);
    await type(field("vault-entry-name"), "x".repeat(267));
    expect(save.disabled).toBe(false);
  });

  it("rejects non-printable aliases and counts the alias limit by code points", async () => {
    await render(vaultEntry("https://a.example"), "zh-CN");
    await click(buttonNamed("添加"));
    await type(field("vault-entry-username"), "u");
    await type(field("vault-entry-password"), "p");
    const save = field("vault-entry-save");
    for (const bad of ["line\u2028break", "zero\u200bwidth", "c1\u0085", "bell\u0007"]) {
      await type(field("vault-entry-name"), bad);
      expect(save.disabled).toBe(true);
    }
    await type(field("vault-entry-name"), "😀".repeat(268));
    expect(save.disabled).toBe(true);
    await type(field("vault-entry-name"), "😀".repeat(267));
    expect(save.disabled).toBe(false);
  });

  it("submits once even when save is clicked twice in the same tick", async () => {
    await render(vaultEntry("https://a.example"), "zh-CN");
    await click(buttonNamed("添加"));
    await type(field("vault-entry-username"), "u");
    await type(field("vault-entry-password"), "p");
    const save = field("vault-entry-save");
    await act(async () => {
      save.click();
      save.click();
    });
    expect(answers).toHaveLength(1);
  });

  it("keeps the two secrets independently masked and requires a valid site and consent", async () => {
    await render(vaultEntry(), "zh-CN");
    expect(host.textContent).toContain("安全存储");
    await click(buttonNamed("添加"));
    expect(document.querySelector("h2")?.textContent).toBe("保存登录信息");
    const save = buttonNamed("保存");
    const site = field("vault-entry-site");
    const username = field("vault-entry-username");
    const password = field("vault-entry-password");
    const key = field("vault-entry-key");
    const consent = document.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    expect(consent.checked).toBe(true);
    for (const input of [site, username, password, key]) expect(input.placeholder).toBeTruthy();
    expect(site.readOnly).toBe(false);
    expect([password.type, key.type]).toEqual(["password", "password"]);
    const eye = (label: string) =>
      document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
    await click(eye("显示密码"));
    expect([password.type, key.type]).toEqual(["text", "password"]);
    await click(eye("显示 API Key"));
    await click(eye("隐藏密码"));
    expect([password.type, key.type]).toEqual(["password", "text"]);
    await type(site, "GoGo.xxx.xxx:8443/login");
    expect(document.body.textContent).toContain("https://gogo.xxx.xxx:8443");
    expect(consent.checked).toBe(false);
    await click(consent);
    expect(consent.checked).toBe(true);
    await type(username, " fixture-user ");
    expect(save.disabled).toBe(true);
    await type(password, "   ");
    expect(save.disabled).toBe(true);
    await type(password, " fixture-pass ");
    await type(key, "   ");
    expect(save.disabled).toBe(false);
    await type(username, "   ");
    expect(save.disabled).toBe(true);
    await type(username, " fixture-user ");
    await click(consent);
    expect(save.disabled).toBe(true);
    await act(async () => {
      save.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(answers).toEqual([]);
    expect(document.body.textContent).not.toContain("fixture-");
    await click(consent);
    await click(save);
    expect(answers).toEqual([
      {
        ok: true,
        value: {
          origin: "https://gogo.xxx.xxx:8443",
          username: "fixture-user",
          password: " fixture-pass ",
        },
      },
    ]);
  });

  it.each(["Cancel", "Close", "Escape"])(
    "discards both inputs on %s and answers null once",
    async (action) => {
      await render(vaultEntry("https://gogogo.xxx.xxx"));
      await click(buttonNamed("Add"));
      const password = field("vault-entry-password");
      const key = field("vault-entry-key");
      await type(password, "fixture-password");
      await type(key, "fixture-key");
      if (action === "Escape") {
        await act(async () => {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        });
      } else {
        await click(
          action === "Close" ? document.querySelector(".modal-close")! : buttonNamed("Cancel"),
        );
      }
      expect(answers).toEqual([{ ok: true, value: null }]);
      expect(document.querySelector("[role=dialog]")).toBeNull();
      expect([password.isConnected, key.isConnected]).toEqual([false, false]);
      expect(document.body.textContent).not.toContain("fixture-");
    },
  );

  it("keeps the old save-login bound to the page with only identifier, password and a password eye", async () => {
    await render(
      shown("vault.save_login", { origin: "http://127.0.0.1:9", site: "notes" }),
      "zh-CN",
    );
    expect(document.querySelectorAll("[data-testid=vault-save] input")).toHaveLength(2);
    expect(document.querySelector("[data-testid=vault-entry-name]")).toBeNull();
    expect(document.querySelector("[data-testid=vault-save-name]")).toBeNull();
    expect(document.querySelector("[data-testid=vault-save-key]")).toBeNull();
    expect(document.body.textContent).not.toContain("API Key");
    const password = field("vault-save-password");
    const eye = document.querySelector<HTMLButtonElement>('[aria-label="显示密码"]')!;
    expect(eye.getAttribute("aria-pressed")).toBe("false");
    expect(eye.getAttribute("aria-controls")).toBe(password.id);
    await click(eye);
    expect(password.type).toBe("text");
    expect(document.querySelector('[aria-label="隐藏密码"]')?.getAttribute("aria-pressed")).toBe(
      "true",
    );
    await type(field("vault-save-identifier"), "ada@example.test");
    await type(password, "fixture-pw");
    await click(field("vault-save-submit"));
    expect(answers).toEqual([
      { value: JSON.stringify({ identifier: "ada@example.test", password: "fixture-pw" }) },
    ]);
  });

  it("saves a login as identifier and password JSON, and a refusal is an empty value", async () => {
    await render(shown("vault.save_login", { origin: "http://127.0.0.1:9", site: "notes" }));
    expect(document.body.textContent).toContain("notes");
    expect(document.body.textContent).toContain("http://127.0.0.1:9");
    expect(field("vault-save-identifier").type).toBe("text");
    expect(field("vault-save-identifier").autocomplete).toBe("username");
    expect(field("vault-save-password").type).toBe("password");
    const submit = field("vault-save-password").form?.querySelector(
      "[data-testid=vault-save-submit]",
    );
    if (!(submit instanceof HTMLButtonElement)) throw new Error("missing save");
    expect(submit.disabled).toBe(true);

    await type(field("vault-save-identifier"), "ada@example.test");
    expect(submit.disabled).toBe(true);
    await type(field("vault-save-password"), "fixture-pw");
    expect(submit.disabled).toBe(false);
    expect(document.body.textContent).not.toContain("fixture-pw");
    await click(submit);

    expect(answers).toEqual([
      { value: JSON.stringify({ identifier: "ada@example.test", password: "fixture-pw" }) },
    ]);
    expect(JSON.parse((answers[0] as { value: string }).value)).toEqual({
      identifier: "ada@example.test",
      password: "fixture-pw",
    });

    answers.length = 0;
    await render(shown("vault.save_login", { origin: "http://127.0.0.1:9", site: "notes" }));
    await type(field("vault-save-password"), "fixture-pw");
    await click(buttonNamed("Don't save"));
    expect(answers).toEqual([{ value: "" }]);
    expect(JSON.stringify(answers)).not.toContain("fixture-pw");

    answers.length = 0;
    await render(shown("vault.save_login", { site: "notes" }), "pt-BR");
    expect(document.body.textContent).toContain("Salvar este acesso");
    await type(field("vault-save-password"), "fixture-pw");
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(answers).toEqual([{ value: "" }]);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(answers).toHaveLength(1);
    expect(document.body.textContent).not.toContain("fixture-pw");
  });

  it("unlocks with a masked master password, or keeps the manager locked", async () => {
    await render(shown("vault.unlock_prompt", { backend: "notes", display_name: "Notes" }));
    expect(document.body.textContent).toContain("Unlock Notes");
    expect(field("vault-unlock-password").type).toBe("password");
    await click(buttonNamed("Keep locked"));
    expect(answers).toEqual([{ value: "" }]);

    answers.length = 0;
    await render(shown("vault.unlock_prompt", { backend: "notes", display_name: "Notes" }));
    await type(field("vault-unlock-password"), "fixture-master");
    expect(document.body.textContent).not.toContain("fixture-master");
    await click(field("vault-unlock-password").form!.querySelector("button.primary")!);
    expect(answers).toEqual([{ value: "fixture-master" }]);
  });

  it("sends a verification code without echoing it into the window text", async () => {
    await render(shown("vault.code", { site: "notes", hint: "Code from the sign-in message." }));
    expect(document.body.textContent).toContain("Code from the sign-in message.");
    expect(field("vault-code-input").type).toBe("password");
    await type(field("vault-code-input"), " 123456 ");
    expect(document.body.textContent).not.toContain("123456");
    await click(field("vault-code-input").form!.querySelector("[data-testid=vault-code-submit]")!);
    expect(answers).toEqual([{ value: "123456" }]);
  });

  it("shows the secret's environment variable in a window and keeps sudo inline", async () => {
    await render(shown("secret", { env_var: "SERVICE_TOKEN", prompt: "Enter the service token." }));
    expect(document.querySelector("[data-testid=secret]")?.getAttribute("role")).toBe("dialog");
    expect(document.querySelector("[data-testid=secret-env]")?.textContent).toBe("SERVICE_TOKEN");
    expect(document.body.textContent).toContain("Enter the service token.");
    expect(field("secret-input").type).toBe("password");
    await type(field("secret-input"), "fixture-token");
    expect(document.body.textContent).not.toContain("fixture-token");
    await click(buttonNamed("Send"));
    expect(answers).toEqual([{ value: "fixture-token" }]);

    answers.length = 0;
    await render(shown("secret", { env_var: "SERVICE_TOKEN", prompt: "Enter the service token." }));
    await click(document.querySelector<HTMLButtonElement>(".modal-close")!);
    expect(answers).toEqual([{ value: "" }]);

    await render(shown("sudo", { prompt: "sudo password." }));
    const card = host.querySelector("[data-testid=sudo]");
    expect(card?.tagName).toBe("ARTICLE");
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(field("sudo-input").type).toBe("password");
    await type(field("sudo-input"), "fixture-sudo");
    await click(buttonNamed("Send"));
    expect(answers.at(-1)).toEqual({ value: "fixture-sudo" });

    await render(shown("approval", { command: "echo approved", description: "Run a command." }));
    expect(host.querySelector("[data-testid=approval]")).not.toBeNull();
  });
});
