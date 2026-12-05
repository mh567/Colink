import { Alert, Button, Input, Modal, Select, Space, Typography } from "antd";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  desktopLocalBrowser,
  type BrowserForm,
  type BrowserFormOutcome,
  type BrowserFormReceipt,
  type BrowserFormReview,
  type LocalBrowserRead,
} from "../../../api/desktop";

const outcomeKeys = {
  action_sent: "operationSent",
  outcome_unknown: "chatFormCheckResult",
  stale: "operationStale",
  cancelled: "operationCancelled",
} as const;

export default function ChatLocalBrowserForm({
  request,
  initialInstruction,
  onClose,
}: {
  request: () => LocalBrowserRead;
  initialInstruction: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [forms, setForms] = useState<BrowserForm[]>();
  const [formId, setFormId] = useState<string>();
  const [submitId, setSubmitId] = useState<string>();
  const [instruction, setInstruction] = useState(initialInstruction);
  const [review, setReview] = useState<BrowserFormReview>();
  const [outcome, setOutcome] = useState<BrowserFormOutcome>();
  const [receipt, setReceipt] = useState<BrowserFormReceipt>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const form = forms?.find(({ id }) => id === formId);
  const uncertain = outcome === "outcome_unknown";
  const browser = desktopLocalBrowser()!;
  const showUncertain = async () => {
    setOutcome("outcome_unknown");
    setReceipt(undefined);
    try {
      setReceipt(await browser.pendingForm!(request()));
    } catch {
      setError(t("localBrowser.chatFormReceiptUnavailable"));
    }
  };

  const run = async (operation: () => Promise<void>, submitting = false) => {
    setBusy(true);
    setError(undefined);
    try {
      await operation();
    } catch (cause) {
      const code = String(cause).match(/\bBROWSER_[A-Z_]+\b/)?.[0];
      if (code === "BROWSER_FORM_OUTCOME_UNKNOWN" || (submitting && !code)) {
        await showUncertain();
      } else {
        setError(
          t(`localBrowser.errors.${code ?? "BROWSER_TASK_FAILED"}`, {
            defaultValue: t("localBrowser.errors.BROWSER_TASK_FAILED"),
          }),
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const read = async () => {
    setForms(undefined);
    setFormId(undefined);
    setSubmitId(undefined);
    setReview(undefined);
    setOutcome(undefined);
    const available = await browser.forms!(request());
    setForms(available);
    if (available.length === 1) {
      setFormId(available[0].id);
      if (available[0].submitters.length === 1)
        setSubmitId(available[0].submitters[0].id);
    }
  };
  const showValue = (value: string | boolean) =>
    typeof value === "boolean"
      ? t(`localBrowser.${value ? "checked" : "unchecked"}`)
      : JSON.stringify(value);

  return (
    <Modal
      title={t("localBrowser.forms")}
      open
      onCancel={() => {
        if (!busy) onClose();
      }}
      closable={!busy}
      keyboard={!busy}
      maskClosable={!busy}
      footer={null}
    >
      <Space direction="vertical" style={{ width: "100%" }}>
        {(!uncertain || receipt) && (
          <Typography.Text style={{ overflowWrap: "anywhere" }}>
            {uncertain ? receipt?.destination : request().page.url}
          </Typography.Text>
        )}
        {outcome && (
          <Alert
            type={uncertain || outcome === "stale" ? "warning" : "info"}
            message={t(`localBrowser.${outcomeKeys[outcome]}`)}
            showIcon
          />
        )}
        {error && <Alert type="error" message={error} showIcon />}
        {uncertain && receipt && (
          <Button
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await browser.acknowledgeForm!({
                  ...request(),
                  receiptId: receipt.id,
                });
                setOutcome(undefined);
              })
            }
          >
            {t("localBrowser.chatFormChecked")}
          </Button>
        )}
        {!uncertain && !review && outcome !== "action_sent" && (
          <Button disabled={busy} onClick={() => void run(read)}>
            {t("localBrowser.readForms")}
          </Button>
        )}
        {forms?.length === 0 && (
          <p role="status">{t("localBrowser.chatFormNone")}</p>
        )}
        {!!forms?.length && !outcome && (
          <>
            <Select
              aria-label={t("localBrowser.form")}
              placeholder={t("localBrowser.selectForm")}
              options={forms.map(({ id, label }) => ({ value: id, label }))}
              value={formId}
              disabled={busy}
              onChange={(id) => {
                setFormId(id);
                setSubmitId(undefined);
                setReview(undefined);
              }}
              style={{ width: "100%" }}
            />
            <Select
              aria-label={t("localBrowser.submitter")}
              placeholder={t("localBrowser.selectSubmitter")}
              options={form?.submitters.map(
                ({ id, label, method, action_url }) => ({
                  value: id,
                  label: `${label} (${method.toUpperCase()} ${action_url})`,
                }),
              )}
              value={submitId}
              disabled={busy || !form}
              onChange={(id) => {
                setSubmitId(id);
                setReview(undefined);
              }}
              style={{ width: "100%" }}
            />
            <Input.TextArea
              aria-label={t("localBrowser.formInstruction")}
              placeholder={t("localBrowser.formInstruction")}
              value={instruction}
              maxLength={8000}
              disabled={busy}
              onChange={(event) => {
                setInstruction(event.target.value);
                setReview(undefined);
              }}
            />
            <Typography.Text type="secondary">
              {t("localBrowser.chatFormDisclosure")}
            </Typography.Text>
            <Button
              disabled={
                busy ||
                !formId ||
                !submitId ||
                !instruction.trim() ||
                instruction.length > 8000
              }
              onClick={() =>
                void run(async () => {
                  setReview(undefined);
                  setReview(
                    await browser.suggestForm!({
                      ...request(),
                      formId: formId!,
                      submitId: submitId!,
                      instruction,
                    }),
                  );
                })
              }
            >
              {t("localBrowser.suggestForm")}
            </Button>
          </>
        )}
        {review && (
          <>
            <Typography.Text strong>
              {t("localBrowser.preview")}
            </Typography.Text>
            <div style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>
              {review.destination.method.toUpperCase()}{" "}
              {review.destination.action_url}
              <ul aria-label={t("localBrowser.preview")}>
                {review.changes.map(({ label, before, after }, index) => (
                  <li key={index}>
                    {label}: {showValue(before)} → {showValue(after)}
                  </li>
                ))}
              </ul>
            </div>
            <Button
              type="primary"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  setReview(undefined);
                  setForms(undefined);
                  const result = await browser.submitForm!({
                    ...request(),
                    review: review.id,
                  });
                  if (result === "outcome_unknown") await showUncertain();
                  else setOutcome(result);
                }, true)
              }
            >
              {t("localBrowser.submitForm")}
            </Button>
          </>
        )}
      </Space>
    </Modal>
  );
}
