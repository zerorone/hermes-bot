import { useId, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import type { MessageKey } from "../i18n";
import { normalizeCardOrigin } from "../vault/vault";
import { EyeIcon, ShieldLockIcon } from "./icons";
import { SecureWindow } from "./secure-prompt";

type Translate = (key: MessageKey) => string;
type Card = { origin: string; username: string; password: string; token_key?: string };

function EntryField({
  t,
  label,
  secret,
  ...input
}: ComponentProps<"input"> & { t: Translate; label: string; secret?: boolean }) {
  const id = useId();
  const [visible, setVisible] = useState(false);
  return (
    <div className="entry-field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type={secret && !visible ? "password" : "text"}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        {...input}
      />
      {secret && (
        <button
          type="button"
          className="ghost"
          aria-label={t(visible ? "vault.entry.hide" : "vault.entry.show").replace(
            "{field}",
            label,
          )}
          aria-controls={id}
          onClick={() => setVisible(!visible)}
        >
          <EyeIcon crossed={visible} />
        </button>
      )}
    </div>
  );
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
  const [site, setSite] = useState(origin);
  const [filled, setFilled] = useState(false);
  const username = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const key = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const form = username.current?.form;
    return () => form?.reset();
  }, [phase]);
  if (phase === "done") return null;
  const cancel = () => {
    setPhase("done");
    onAnswer(null);
  };
  const ready = consent && filled && !!site;
  const complete = () => !!username.current?.value.trim() && !!password.current?.value.trim();
  const submit = () => {
    if (!ready || !complete()) return;
    setPhase("done");
    const token = key.current!.value;
    onAnswer({
      origin: site,
      username: username.current!.value.trim(),
      password: password.current!.value,
      ...(token.trim() ? { token_key: token } : {}),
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
          title={
            <>
              <ShieldLockIcon />
              {t("vault.entry.title")}
            </>
          }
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
          <div className="entry-fields" onInput={() => setFilled(complete())}>
            {origin ? (
              <label className="entry-field">
                <span>{t("vault.entry.site")}</span>
                <output data-testid="vault-entry-site">{origin}</output>
              </label>
            ) : (
              <EntryField
                t={t}
                label={t("vault.entry.site")}
                data-testid="vault-entry-site"
                required
                inputMode="url"
                placeholder={t("passwords.sitePlaceholder")}
                onChange={(event) => setSite(normalizeCardOrigin(event.target.value))}
              />
            )}
            <EntryField
              t={t}
              label={t("vault.entry.username")}
              data-testid="vault-entry-username"
              placeholder={t("vault.save.identifier")}
              ref={username}
              required
            />
            <EntryField
              t={t}
              label={t("vault.save.password")}
              data-testid="vault-entry-password"
              placeholder={t("vault.entry.passwordPlaceholder")}
              ref={password}
              secret
              required
            />
            <EntryField
              t={t}
              label="APIKEY"
              data-testid="vault-entry-key"
              ref={key}
              secret
              placeholder={t("vault.entry.optional")}
            />
          </div>
          {!origin && (
            <p className="secure-origin" aria-live="polite">
              {site || t("passwords.problem.origin")}
            </p>
          )}
          <label className="check">
            <input
              type="checkbox"
              checked={consent}
              onChange={(event) => setConsent(event.target.checked)}
            />
            {t("vault.entry.confirm")}
          </label>
        </SecureWindow>
      )}
    </article>
  );
}
