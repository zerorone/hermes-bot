import { useCallback, useEffect, useRef, useState } from "react";
import type { MessageKey } from "../i18n";
import { isMethodNotFound } from "../protocol/frames";
import { modalErrorText } from "../bots/edit-dialog";
import {
  EMPTY_LOGIN,
  IDENTIFIER_TYPES,
  isLocal,
  loginFormFor,
  loginProblem,
  managerSources,
  managerState,
  matchesQuery,
  normalizeOrigin,
  siteOf,
  vaultApi,
  type IdentifierType,
  type LoginForm,
  type VaultItem,
  type VaultRequest,
  type VaultSource,
} from "../vault/vault";
import { ConfirmDialog } from "./dialogs";
import { useOverlay } from "./overlays";
import {
  AccessSection,
  AccessSubHead,
  IntegrationRow,
  LetterMark,
  type RowAction,
  type StatusTone,
} from "./integration-row";
import {
  FormError,
  LockedFields,
  PendingButton,
  PendingNote,
  usePendingAction,
} from "./pending-action";

type T = (key: MessageKey) => string;

type Load =
  | { state: "loading" }
  | { state: "offline" }
  | { state: "unsupported" }
  | { state: "failed"; error: string }
  | { state: "ready"; items: VaultItem[]; sources: VaultSource[] };

type View =
  | { kind: "list"; returnTo?: VaultItem }
  | { kind: "detail"; item: VaultItem }
  | { kind: "login"; editing: VaultItem | null }
  | { kind: "unlock"; source: VaultSource };

function fill(text: string, values: Record<string, string>): string {
  return Object.entries(values).reduce((out, [key, value]) => out.replace(`{${key}}`, value), text);
}

/**
 * Edit bot > Access > Passwords & Logins: the saved sign-ins of this bot on
 * the open gateway. Each Hermes profile keeps its own vault. Passwords never
 * come back from the gateway; a password typed here goes out in one call and
 * is dropped. The login form and the unlock open in place of the list.
 */
export function PasswordsSection(props: {
  t: T;
  request: VaultRequest;
  connected: boolean;
  /** Name of the open gateway. */
  gatewayName: string;
  profile: string;
  botName: string;
  /** Told when a child screen opens or closes, so the tab can show it alone. */
  onFocus?: (open: boolean) => void;
}) {
  const { t, profile, botName } = props;
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [view, setView] = useState<View>({ kind: "list" });
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const manager = usePendingAction();
  const tRef = useRef(t);
  tRef.current = t;
  const requestRef = useRef(props.request);
  requestRef.current = props.request;
  const focusRef = useRef(props.onFocus);
  focusRef.current = props.onFocus;
  const generation = useRef(0);

  const api = useCallback(
    () => vaultApi((method, params) => requestRef.current(method, params), profile),
    [profile],
  );

  const reload = useCallback(async () => {
    const mine = ++generation.current;
    setView({ kind: "list" });
    if (!props.connected) {
      setLoad({ state: "offline" });
      return;
    }
    setLoad({ state: "loading" });
    try {
      const calls = api();
      const [items, sources] = await Promise.all([
        calls.list(),
        calls.sources().catch(() => [] as VaultSource[]),
      ]);
      if (mine !== generation.current) return;
      if (items.length <= 4) setQuery("");
      setLoad({ state: "ready", items, sources });
    } catch (failure) {
      if (mine !== generation.current) return;
      if (isMethodNotFound(failure)) setLoad({ state: "unsupported" });
      else setLoad({ state: "failed", error: modalErrorText(failure, tRef.current) });
    }
  }, [api, props.connected]);

  useEffect(() => {
    setQuery("");
    void reload();
  }, [reload]);

  const childOpen = view.kind !== "list";
  useEffect(() => {
    focusRef.current?.(childOpen);
  }, [childOpen]);
  useEffect(() => () => focusRef.current?.(false), []);

  const locked = busy || manager.pending;

  async function managerAction(work: () => Promise<void>) {
    const done = await manager.run(work, t("passwords.managerFailed"), {
      describe: (failure) => modalErrorText(failure, t),
    });
    if (done) {
      manager.finish();
      await reload();
    }
  }

  const managers = load.state === "ready" ? managerSources(load.sources) : [];
  const back = () => setView({ kind: "list" });
  const open = (item: VaultItem) => setView({ kind: "detail", item });
  if (view.kind === "detail" && load.state === "ready") {
    const { item } = view;
    return (
      <ItemDetail
        t={t}
        item={item}
        sourceName={sourceName(load.sources, item.backend)}
        onBack={() => setView({ kind: "list", returnTo: item })}
        onEdit={() => setView({ kind: "login", editing: item })}
        onRemove={async () => {
          await api().remove(item.id);
          await reload();
        }}
      />
    );
  }
  if (view.kind === "login") {
    return (
      <LoginEditor
        t={t}
        editing={view.editing}
        gatewayName={props.gatewayName}
        botName={botName}
        onBusy={setBusy}
        onCancel={() => (view.editing ? open(view.editing) : back())}
        onSave={async (form) => {
          await api().saveLogin(form, view.editing);
          await reload();
        }}
      />
    );
  }
  if (view.kind === "unlock") {
    return (
      <UnlockManager
        t={t}
        source={view.source}
        onBusy={setBusy}
        onCancel={back}
        onUnlock={async (password) => {
          await api().unlock(view.source.name, password);
          await reload();
        }}
      />
    );
  }
  return (
    <AccessSection
      title={t("passwords.title")}
      testId="passwords"
      add={
        load.state === "ready"
          ? {
              label: t("passwords.add"),
              testId: "passwords-add",
              disabled: locked,
              onClick: () => setView({ kind: "login", editing: null }),
            }
          : null
      }
    >
      <p className="note access-lead">{t("passwords.lead")}</p>
      <PasswordsBody
        t={t}
        load={load}
        query={query}
        setQuery={(value) => {
          back();
          setQuery(value);
        }}
        returnTo={view.kind === "list" ? view.returnTo : undefined}
        locked={locked}
        onRetry={() => void reload()}
        onOpen={open}
      />
      {managers.length > 0 ? (
        <div className="access-list-wrap" data-testid="passwords-managers">
          <h4 className="access-subtitle">{t("passwords.managers")}</h4>
          <ul className="access-list">
            {managers.map((source) => (
              <ManagerRow
                key={source.name}
                t={t}
                source={source}
                disabled={locked}
                onUnlock={() => {
                  manager.setError("");
                  setView({ kind: "unlock", source });
                }}
                onLock={() => void managerAction(() => api().lock(source.name))}
                onToggle={(enabled) =>
                  void managerAction(() => api().setSource(source.name, enabled))
                }
              />
            ))}
          </ul>
          <p className="note">{t("passwords.managersNote")}</p>
          <FormError text={manager.error} testId="passwords-manager-error" />
        </div>
      ) : null}
    </AccessSection>
  );
}

function PasswordsBody(props: {
  t: T;
  load: Load;
  query: string;
  returnTo?: VaultItem;
  setQuery: (value: string) => void;
  locked: boolean;
  onRetry: () => void;
  onOpen: (item: VaultItem) => void;
}) {
  const { t, load } = props;
  if (load.state === "loading") {
    return (
      <p className="note" role="status" data-testid="passwords-loading">
        {t("passwords.loading")}
      </p>
    );
  }
  if (load.state === "offline") {
    return (
      <p className="note" data-testid="passwords-offline">
        {t("passwords.offline")}
      </p>
    );
  }
  if (load.state === "unsupported") {
    return (
      <p className="note access-unsupported" data-testid="passwords-unsupported">
        {t("passwords.unsupported")}
      </p>
    );
  }
  if (load.state === "failed") {
    return (
      <div className="access-failed">
        <FormError text={`${t("passwords.loadFailed")} ${load.error}`} testId="passwords-error" />
        <button type="button" className="quiet" onClick={props.onRetry}>
          {t("passwords.retry")}
        </button>
      </div>
    );
  }
  // Number same-site accounts before filtering so even identical masks stay distinct.
  const counts = new Map<string, number>();
  const shown = load.items.flatMap((item) => {
    // URL parsing would turn a stray "@alice" into the host "alice".
    const site = item.origin.includes("@") ? "" : siteOf(normalizeOrigin(item.origin));
    const position = (counts.get(site) ?? 0) + 1;
    counts.set(site, position);
    return matchesQuery(item, props.query) ? [{ item, site, position }] : [];
  });
  return (
    <div className="access-list-wrap" data-testid="passwords-list">
      {load.items.length > 4 ? (
        <input
          type="search"
          className="access-search"
          placeholder={t("passwords.search")}
          aria-label={t("passwords.search")}
          data-testid="passwords-search"
          value={props.query}
          onChange={(event) => props.setQuery(event.target.value)}
        />
      ) : null}
      {load.items.length === 0 ? (
        <p className="note" data-testid="passwords-empty">
          {t("passwords.empty")}
        </p>
      ) : shown.length === 0 ? (
        <p className="note">{t("passwords.noMatch")}</p>
      ) : (
        <ul className="access-list">
          {shown.map(({ item, site, position }) => (
            <ItemRow
              key={`${item.backend}:${item.id}`}
              t={t}
              item={item}
              site={site}
              position={site && (counts.get(site) ?? 0) > 1 ? position : undefined}
              autoFocus={item === props.returnTo}
              sourceName={sourceName(load.sources, item.backend)}
              disabled={props.locked}
              onOpen={() => props.onOpen(item)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function sourceName(sources: VaultSource[], backend: string): string {
  return sources.find((source) => source.name === backend)?.displayName ?? backend;
}

function ItemRow(props: {
  t: T;
  item: VaultItem;
  site: string;
  position?: number;
  autoFocus: boolean;
  sourceName: string;
  disabled: boolean;
  onOpen: () => void;
}) {
  const { t, item } = props;
  const account = item.identifier.trim();
  const folded = account.toLowerCase();
  // A manager may use the sign-in address as all or part of the display name.
  const label =
    item.label === item.origin || (account && item.label.toLowerCase().includes(folded))
      ? ""
      : item.label.trim();
  const site = props.site.toLowerCase() === folded ? "" : props.site;
  const kind = t(`passwords.kind.${item.kind}`);
  const title = site || label || kind;
  const chars = [...account];
  const masked = chars.length > 2 ? `${chars[0]}•••${chars.at(-1)}` : "•••";
  const detail = [
    label !== title && label,
    item.kind !== "login" && kind !== title && kind,
    account && masked,
    props.position && `#${props.position}`,
    !isLocal(item) && fill(t("passwords.fromSource"), { name: props.sourceName }),
    item.hasOtp && t("passwords.otpBadge"),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <li>
      <button
        type="button"
        className="password-row"
        autoFocus={props.autoFocus}
        data-testid={`passwords-item-${item.id}`}
        disabled={props.disabled}
        onClick={props.onOpen}
      >
        <LetterMark name={title.replace(/^www\./, "")} />
        <span>
          <strong>{title}</strong>
          {detail && <small>{detail}</small>}
        </span>
        <span aria-hidden="true">›</span>
      </button>
    </li>
  );
}

function ItemDetail(props: {
  t: T;
  item: VaultItem;
  sourceName: string;
  onBack: () => void;
  onEdit: () => void;
  onRemove: () => Promise<void>;
}) {
  const { t, item, sourceName } = props;
  const [confirming, setConfirming] = useState(false);
  useOverlay("inline", true, props.onBack);
  const detail = useRef<HTMLElement>(null);
  useEffect(() => {
    detail.current?.querySelector("button")?.focus();
  }, []);
  const local = isLocal(item);
  return (
    <section className="access-child" data-testid="passwords-detail" ref={detail}>
      <AccessSubHead
        title={t("passwords.details")}
        backLabel={t("passwords.title")}
        testId="passwords-detail-back"
        onBack={props.onBack}
      />
      <dl className="password-facts">
        <div>
          <dt>{t("passwords.label")}</dt>
          <dd>{item.label}</dd>
        </div>
        {item.origin && (
          <div>
            <dt>{t("passwords.site")}</dt>
            <dd>{item.origin}</dd>
          </div>
        )}
        {item.identifier && (
          <div>
            <dt>
              {item.identifierType
                ? t(`passwords.identifierType.${item.identifierType}`)
                : t("nav.account")}
            </dt>
            <dd>{item.identifier}</dd>
          </div>
        )}
        <div>
          <dt>{t("passwords.source")}</dt>
          <dd>{local ? sourceName : fill(t("passwords.readOnly"), { name: sourceName })}</dd>
        </div>
      </dl>
      {item.hasOtp && <span className="access-tag">{t("passwords.otpBadge")}</span>}
      {local && item.kind === "login" && (
        <button
          type="button"
          className="quiet"
          data-testid={`passwords-edit-${item.id}`}
          onClick={props.onEdit}
        >
          {t("passwords.edit")}
        </button>
      )}
      {local && (
        <button
          type="button"
          className="quiet danger-text"
          data-testid={`passwords-remove-${item.id}`}
          onClick={() => setConfirming(true)}
        >
          {t("passwords.remove")}
        </button>
      )}
      {confirming && (
        <ConfirmDialog
          title={fill(t("passwords.removeTitle"), { name: item.label })}
          body={fill(t("passwords.removeBody"), { site: siteOf(item.origin) || item.label })}
          confirmLabel={t("passwords.remove")}
          cancelLabel={t("nav.cancel")}
          pendingLabel={t("passwords.removing")}
          slowText={t("passwords.removing")}
          errorFallback={t("passwords.removeFailed")}
          danger
          testId="passwords-confirm-remove"
          onCancel={() => setConfirming(false)}
          onConfirm={props.onRemove}
        />
      )}
    </section>
  );
}

const MANAGER_TONE: Record<ReturnType<typeof managerState>, StatusTone> = {
  locked: "warn",
  unlocked: "ok",
  off: "off",
  missing: "error",
};

function ManagerRow(props: {
  t: T;
  source: VaultSource;
  disabled: boolean;
  onUnlock: () => void;
  onLock: () => void;
  onToggle: (enabled: boolean) => void;
}) {
  const { t, source } = props;
  const state = managerState(source);
  const action: RowAction | null =
    state === "locked"
      ? {
          label: t("passwords.unlock"),
          testId: `passwords-unlock-${source.name}`,
          disabled: props.disabled,
          onClick: props.onUnlock,
        }
      : state === "unlocked"
        ? {
            label: t("passwords.lock"),
            testId: `passwords-lock-${source.name}`,
            disabled: props.disabled,
            onClick: props.onLock,
          }
        : null;
  return (
    <IntegrationRow
      testId={`passwords-manager-${source.name}`}
      mark={<LetterMark name={source.displayName} />}
      title={source.displayName}
      dimmed={state === "off"}
      status={{ tone: MANAGER_TONE[state] ?? "neutral", label: t(`passwords.manager.${state}`) }}
      action={action}
      menu={{
        label: fill(t("access.moreFor"), { name: source.displayName }),
        testId: `passwords-manager-more-${source.name}`,
        disabled: props.disabled,
        items:
          state === "missing"
            ? []
            : [
                {
                  label: source.enabled ? t("passwords.turnOff") : t("passwords.turnOn"),
                  testId: `passwords-toggle-${source.name}`,
                  onSelect: () => props.onToggle(!source.enabled),
                },
              ],
      }}
    />
  );
}

function LoginEditor(props: {
  t: T;
  editing: VaultItem | null;
  gatewayName: string;
  botName: string;
  onBusy: (busy: boolean) => void;
  onCancel: () => void;
  onSave: (form: LoginForm) => Promise<void>;
}) {
  const { t, editing } = props;
  const [form, setForm] = useState<LoginForm>(() =>
    editing ? loginFormFor(editing) : { ...EMPTY_LOGIN },
  );
  const [problem, setProblem] = useState("");
  const action = usePendingAction();
  const onBusy = props.onBusy;
  useEffect(() => {
    onBusy(action.pending);
    return () => onBusy(false);
  }, [action.pending, onBusy]);
  const set = (patch: Partial<LoginForm>) => setForm((current) => ({ ...current, ...patch }));
  const cancel = () => {
    if (!action.pending) props.onCancel();
  };
  return (
    <form
      className="access-child"
      autoComplete="off"
      data-testid="passwords-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (action.pending) return;
        const found = loginProblem(form, Boolean(editing));
        setProblem(found ? t(`passwords.problem.${found}`) : "");
        if (found) return;
        void action
          .run(() => props.onSave(form), t("passwords.saveFailed"), {
            describe: (failure) => modalErrorText(failure, t),
          })
          .then((done) => {
            if (done) setForm({ ...EMPTY_LOGIN });
          });
      }}
    >
      <AccessSubHead
        title={editing ? t("passwords.editTitle") : t("passwords.addTitle")}
        backLabel={t(editing ? "passwords.details" : "passwords.title")}
        testId="passwords-form-close"
        disabled={action.pending}
        onBack={cancel}
      />
      <p className="note">
        {fill(t("passwords.formLead"), { name: props.gatewayName, bot: props.botName })}
      </p>
      <LockedFields locked={action.pending}>
        <label>
          {t("passwords.site")}
          <input
            value={form.origin}
            placeholder={t("passwords.sitePlaceholder")}
            data-testid="passwords-origin"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            inputMode="url"
            onChange={(event) => set({ origin: event.target.value })}
          />
        </label>
        <p className="note">{t("passwords.siteNote")}</p>
        <label>
          {t("passwords.label")}
          <input
            value={form.label}
            placeholder={t("passwords.labelPlaceholder")}
            data-testid="passwords-label"
            onChange={(event) => set({ label: event.target.value })}
          />
        </label>
        <label>
          {t("passwords.identifierType")}
          <select
            value={form.identifierType}
            data-testid="passwords-identifier-type"
            onChange={(event) => set({ identifierType: event.target.value as IdentifierType })}
          >
            {IDENTIFIER_TYPES.map((type) => (
              <option key={type} value={type}>
                {t(`passwords.identifierType.${type}`)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("passwords.identifier")}
          <input
            value={form.identifier}
            data-testid="passwords-identifier"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(event) => set({ identifier: event.target.value })}
          />
        </label>
        <label>
          {t("passwords.password")}
          <input
            type="password"
            value={form.password}
            placeholder={editing ? t("passwords.keepPlaceholder") : ""}
            data-testid="passwords-password"
            autoComplete="new-password"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(event) => set({ password: event.target.value })}
          />
        </label>
        <label>
          {t("passwords.otp")}
          <input
            type="password"
            value={form.otpSecret}
            placeholder={
              editing?.hasOtp ? t("passwords.keepPlaceholder") : t("passwords.otpPlaceholder")
            }
            data-testid="passwords-otp"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(event) => set({ otpSecret: event.target.value })}
          />
        </label>
        <p className="note">{t("passwords.otpNote")}</p>
      </LockedFields>
      <FormError text={problem || action.error} testId="passwords-form-error" />
      <PendingNote show={action.slow} text={t("passwords.slowSave")} />
      <div className="choices">
        <button type="button" className="quiet" disabled={action.pending} onClick={cancel}>
          {t("nav.cancel")}
        </button>
        <PendingButton
          pending={action.pending}
          label={t("passwords.save")}
          pendingLabel={t("passwords.saving")}
          testId="passwords-save"
        />
      </div>
    </form>
  );
}

function UnlockManager(props: {
  t: T;
  source: VaultSource;
  onBusy: (busy: boolean) => void;
  onCancel: () => void;
  onUnlock: (password: string) => Promise<void>;
}) {
  const { t, source } = props;
  const [password, setPassword] = useState("");
  const action = usePendingAction();
  const onBusy = props.onBusy;
  useEffect(() => {
    onBusy(action.pending);
    return () => onBusy(false);
  }, [action.pending, onBusy]);
  const cancel = () => {
    if (!action.pending) props.onCancel();
  };
  return (
    <form
      className="access-child"
      autoComplete="off"
      data-testid="passwords-unlock-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (action.pending || !password) return;
        void action
          .run(() => props.onUnlock(password), t("passwords.managerFailed"), {
            describe: (failure) => modalErrorText(failure, t),
          })
          .then(() => setPassword(""));
      }}
    >
      <AccessSubHead
        title={fill(t("passwords.unlockTitle"), { name: source.displayName })}
        backLabel={t("passwords.title")}
        disabled={action.pending}
        onBack={cancel}
      />
      <p className="note">{fill(t("passwords.unlockLead"), { name: source.displayName })}</p>
      <LockedFields locked={action.pending}>
        <label>
          {t("passwords.masterPassword")}
          <input
            type="password"
            value={password}
            data-testid="passwords-master"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
      </LockedFields>
      <FormError text={action.error} testId="passwords-unlock-error" />
      <div className="choices">
        <button type="button" className="quiet" disabled={action.pending} onClick={cancel}>
          {t("nav.cancel")}
        </button>
        <PendingButton
          pending={action.pending}
          disabled={!password}
          label={t("passwords.unlock")}
          pendingLabel={t("passwords.unlocking")}
          testId="passwords-unlock-submit"
        />
      </div>
    </form>
  );
}
