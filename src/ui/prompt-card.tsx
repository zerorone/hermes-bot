import { useEffect, useRef, useState } from "react";
import {
  clarifyCancel,
  clarifyQuestions,
  clarifySubmit,
  clarifyValues,
  type ShownPrompt,
} from "../chat/clarify";
import { approvalChoices, declinedValue, isVaultRequest, VAULT_ENTRY } from "../chat/native";
import type { MessageKey } from "../i18n";
import { CheckIcon } from "./icons";
import { SecurePrompt } from "./secure-prompt";
import { VaultEntry } from "./vault-entry";

export function PromptCard(props: {
  t: (key: MessageKey) => string;
  prompt: ShownPrompt;
  onAnswer: (id: string | number, result: unknown) => void;
  onLock?: (id: string | number, qid: string, answer: string | null) => void;
  onAck?: (id: string | number) => void;
}) {
  const request = props.prompt.request;
  const params = request.params;
  const acked = useRef(false);
  useEffect(() => {
    if (acked.current) return;
    if (request.method !== "approval" || props.prompt.status !== "open") return;
    acked.current = true;
    props.onAck?.(request.id);
  }, [props.onAck, props.prompt.status, request.id, request.method]);

  if (request.method === VAULT_ENTRY) {
    if (typeof params.origin !== "string" || props.prompt.status !== "open") return null;
    return (
      <VaultEntry
        key={request.id}
        t={props.t}
        origin={params.origin}
        onAnswer={(value) => props.onAnswer(request.id, { ok: true, value })}
      />
    );
  }
  if (request.method === "secret" || isVaultRequest(request.method)) {
    return <SecurePrompt {...props} />;
  }
  if (request.method === "sudo") {
    return <SudoCard {...props} />;
  }
  if (request.method === "approval") {
    const choices = approvalChoices(params.choices);
    return (
      <article className="prompt" data-testid="approval">
        <h3>{props.t("approval.title")}</h3>
        {typeof params.command === "string" ? <code>{params.command}</code> : null}
        {typeof params.description === "string" ? <p>{params.description}</p> : null}
        <div className="prompt-actions">
          {choices.map((choice) => (
            <button
              key={choice}
              type="button"
              className={
                choice === "once" ? "primary" : choice === "deny" ? "quiet danger-text" : "quiet"
              }
              data-choice={choice}
              onClick={() => props.onAnswer(request.id, { choice })}
            >
              {choiceLabel(props.t, choice)}
            </button>
          ))}
        </div>
      </article>
    );
  }
  return <ClarifyCard {...props} />;
}

function SudoCard(props: {
  t: (key: MessageKey) => string;
  prompt: ShownPrompt;
  onAnswer: (id: string | number, result: unknown) => void;
}) {
  const [text, setText] = useState("");
  const request = props.prompt.request;
  const params = request.params;
  return (
    <article className="prompt" data-testid="sudo">
      <h3>{props.t("sudo.title")}</h3>
      {typeof params.prompt === "string" ? <p>{params.prompt}</p> : null}
      {typeof params.description === "string" ? <p>{params.description}</p> : null}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          props.onAnswer(request.id, { value: text });
        }}
      >
        <input
          type="password"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          data-testid="sudo-input"
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder={props.t("sudo.placeholder")}
        />
        <div className="prompt-actions">
          <button className="primary" type="submit">
            {props.t("secret.send")}
          </button>
          <button
            type="button"
            className="quiet"
            onClick={() => props.onAnswer(request.id, declinedValue())}
          >
            {props.t("secret.decline")}
          </button>
        </div>
      </form>
    </article>
  );
}

function ClarifyCard(props: {
  t: (key: MessageKey) => string;
  prompt: ShownPrompt;
  onAnswer: (id: string | number, result: unknown) => void;
  onLock?: (id: string | number, qid: string, answer: string | null) => void;
}) {
  const request = props.prompt.request;
  const questions = clarifyQuestions(request.params);
  const locked = props.prompt.locked;
  const closed = props.prompt.status !== "open";
  const [drafts, setDrafts] = useState<Record<string, string[] | string>>({});
  const sentLocks = useRef(new Set<string>());
  const testId =
    props.prompt.status === "expired"
      ? "clarify-expired"
      : props.prompt.status === "answered"
        ? "clarify-answered"
        : "clarify";

  const choose = (qid: string, label: string, multi: boolean) => {
    if (closed || qid in locked) return;
    const draft = drafts[qid];
    const current = Array.isArray(draft) ? draft : [];
    const next = multi
      ? current.includes(label)
        ? current.filter((item) => item !== label)
        : [...current, label]
      : [label];
    setDrafts((prev) => ({ ...prev, [qid]: next }));
    if (multi) return;
    // 最后一锁会让网关立即结算，多题至少留一题等整批提交。
    if (
      questions.length > 1 &&
      questions.every((q) => q.qid === qid || q.qid in locked || sentLocks.current.has(q.qid))
    )
      return;
    sentLocks.current.add(qid);
    props.onLock?.(request.id, qid, label);
    if (questions.length === 1) {
      props.onAnswer(request.id, clarifySubmit({ [qid]: label }));
    }
  };

  const submit = () => {
    const answers: Record<string, string | null> = {};
    for (const question of questions) {
      if (question.qid in locked) {
        answers[question.qid] = locked[question.qid] ?? null;
        continue;
      }
      const draft = drafts[question.qid] ?? [];
      const values = typeof draft === "string" ? [draft.trim()] : draft;
      const first = values[0] || null;
      answers[question.qid] = question.multi && first ? JSON.stringify(values) : first;
    }
    props.onAnswer(request.id, clarifySubmit(answers));
  };

  return (
    <article className="prompt clarify-card" data-testid={testId}>
      <h3>{props.t("clarify.title")}</h3>
      {props.prompt.status === "expired" ? (
        <p className="prompt-note">{props.t("clarify.expired")}</p>
      ) : null}
      {props.prompt.status === "answered" ? (
        <p className="prompt-note">{props.t("clarify.answered")}</p>
      ) : null}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!closed) submit();
        }}
      >
        {questions.map((question) => {
          const frozen = closed || question.qid in locked;
          const draft = frozen
            ? clarifyValues(locked[question.qid], question.multi)
            : drafts[question.qid];
          const selected = Array.isArray(draft) ? draft : [];
          const custom = selected.filter((value) => !question.choices.includes(value));
          return (
            <fieldset key={question.qid} disabled={frozen}>
              <legend>{question.question}</legend>
              {question.multi && !frozen && <p className="hint">{props.t("clarify.multi")}</p>}
              {question.choices.length > 0 && (
                <div className="prompt-choices">
                  {question.choices.map((choice) => {
                    const on = selected.includes(choice);
                    return (
                      <button
                        key={choice}
                        type="button"
                        className="quiet choice"
                        aria-pressed={on}
                        disabled={frozen}
                        onClick={() => choose(question.qid, choice, question.multi)}
                      >
                        {choice}
                        {on && <CheckIcon />}
                      </button>
                    );
                  })}
                </div>
              )}
              {frozen ? (
                custom.length ? (
                  <p>{custom.join(", ")}</p>
                ) : selected.length ? null : (
                  <p className="prompt-note">{props.t("clarify.noAnswer")}</p>
                )
              ) : (
                <input
                  type="text"
                  value={typeof draft === "string" ? draft : ""}
                  placeholder={props.t("clarify.other")}
                  aria-label={props.t("clarify.other")}
                  onChange={(event) =>
                    setDrafts((prev) => ({ ...prev, [question.qid]: event.target.value }))
                  }
                />
              )}
            </fieldset>
          );
        })}
        {closed ? null : (
          <div className="prompt-actions">
            <button className="primary" type="submit">
              {props.t("clarify.submit")}
            </button>
            <button
              type="button"
              className="quiet"
              onClick={() => props.onAnswer(request.id, clarifyCancel())}
            >
              {props.t("clarify.skip")}
            </button>
          </div>
        )}
      </form>
    </article>
  );
}

function choiceLabel(t: (key: MessageKey) => string, choice: string): string {
  if (choice === "once") return t("approval.once");
  if (choice === "always") return t("approval.always");
  if (choice === "deny") return t("approval.deny");
  if (choice === "session") return t("approval.session");
  return choice;
}
