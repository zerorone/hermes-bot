import { useRef, useState } from "react";
import type { MessageKey } from "../i18n";
import { normalizeCardOrigin } from "../vault/vault";
import { ShieldLockIcon } from "./icons";
import { SecureWindow, VaultField } from "./secure-prompt";

type Translate = (key: MessageKey) => string;
type Card = {
  origin: string;
  username: string;
  password: string;
  token_key?: string;
  name?: string;
  replaces_origin?: string;
};

// 与服务端 plugins/xmuse-vault-cards/entry.py 的 MAX_CARD_NAME_LENGTH 对齐。
const MAX_CARD_NAME_LENGTH = 267;

function printable(value: string): boolean {
  return ![...value].some((ch) => ch !== " " && /[\p{C}\p{Z}]/u.test(ch));
}

export function VaultEntry({
  t,
  origin,
  onAnswer,
}: {
  t: Translate;
  origin: string;
  onAnswer: (value: Card | null) => void;
}) {
  const [phase, setPhase] = useState<"card" | "form" | "done">("card");
  const [consent, setConsent] = useState(true);
  const [confirmedOrigin, setConfirmedOrigin] = useState(normalizeCardOrigin(origin));
  const [site, setSite] = useState(origin);
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [key, setKey] = useState("");
  const sent = useRef(false);
  if (phase === "done") return null;
  const prefilled = normalizeCardOrigin(origin);
  const normalized = normalizeCardOrigin(site);
  const checked = consent && confirmedOrigin === normalized;
  const originHint = !site.trim()
    ? ""
    : normalized
      ? t("vault.entry.originNormalized").replace("{origin}", normalized)
      : t("vault.entry.originInvalid");
  const cleanName = name.trim();
  const nameOk = [...cleanName].length <= MAX_CARD_NAME_LENGTH && printable(cleanName);
  const ready = checked && !!normalized && !!username.trim() && !!password.trim() && nameOk;
  const cancel = () => {
    if (sent.current) return;
    sent.current = true;
    setPhase("done");
    onAnswer(null);
  };
  const submit = () => {
    if (!ready || sent.current) return;
    sent.current = true;
    setPhase("done");
    onAnswer({
      origin: normalized,
      username: username.trim(),
      password,
      ...(key.trim() ? { token_key: key } : {}),
      ...(cleanName ? { name: cleanName } : {}),
      ...(prefilled && normalized !== prefilled ? { replaces_origin: prefilled } : {}),
    });
  };

  return (
    <article className="vault-card">
      <ShieldLockIcon />
      <div>
        <strong>{t("vault.entry.card")}</strong>
        {origin && <div className="note">{origin}</div>}
      </div>
      <button
        type="button"
        className="quiet"
        data-testid="vault-entry-add"
        onClick={() => setPhase("form")}
      >
        {t("attach.add")}
      </button>
      {phase === "form" && (
        <SecureWindow
          testId="vault-entry"
          className="vault-entry"
          title={t("vault.entry.title")}
          closeLabel={t("nav.close")}
          onClose={cancel}
          onSubmit={submit}
          actions={
            <>
              <button type="button" className="quiet" onClick={cancel}>
                {t("nav.cancel")}
              </button>
              <button
                type="submit"
                className="primary"
                disabled={!ready}
                data-testid="vault-entry-save"
              >
                {t("passwords.save")}
              </button>
            </>
          }
        >
          <div className="vault-entry-body">
            <p className="note">{t("vault.entry.lead")}</p>
            <fieldset className="vault-group">
              <legend>{t("vault.entry.websiteGroup")}</legend>
              <VaultField
                label={t("vault.entry.site")}
                data-testid="vault-entry-site"
                inputMode="url"
                placeholder={t("passwords.sitePlaceholder")}
                value={site}
                onChange={(event) => setSite(event.target.value)}
                hint={
                  <div
                    className={site.trim() && !normalized ? "vault-hint error" : "vault-hint"}
                    aria-live="polite"
                    data-testid="vault-entry-origin-status"
                  >
                    {originHint}
                  </div>
                }
              />
              <VaultField
                label={t("vault.entry.nameOptional")}
                data-testid="vault-entry-name"
                placeholder={t("vault.entry.name")}
                value={name}
                onChange={(event) => setName(event.target.value)}
                hint={<div className="vault-hint">{t("vault.entry.nameHint")}</div>}
              />
            </fieldset>
            <fieldset className="vault-group">
              <legend>{t("vault.entry.loginGroup")}</legend>
              <VaultField
                label={t("vault.entry.username")}
                data-testid="vault-entry-username"
                placeholder={t("vault.entry.usernamePlaceholder")}
                value={username}
                onChange={(event) => setUsername(event.target.value)}
              />
              <VaultField
                label={t("vault.entry.password")}
                data-testid="vault-entry-password"
                placeholder={t("vault.entry.passwordPlaceholder")}
                secret={{
                  show: t("vault.entry.showPassword"),
                  hide: t("vault.entry.hidePassword"),
                }}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
              <VaultField
                label={t("vault.entry.keyOptional")}
                data-testid="vault-entry-key"
                placeholder={t("vault.entry.optional")}
                secret={{ show: t("vault.entry.showKey"), hide: t("vault.entry.hideKey") }}
                value={key}
                onChange={(event) => setKey(event.target.value)}
              />
            </fieldset>
            <label className="check">
              <input
                type="checkbox"
                checked={checked}
                onChange={(event) => {
                  if (event.target.checked) {
                    if (normalized) setConfirmedOrigin(normalized);
                    setConsent(true);
                  } else {
                    setConsent(false);
                  }
                }}
              />
              {t("vault.entry.confirm")}
            </label>
          </div>
        </SecureWindow>
      )}
    </article>
  );
}
