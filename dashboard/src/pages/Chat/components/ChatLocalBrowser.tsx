import { Button, Modal, Space, Typography } from "antd";
import { ClipboardPen, ExternalLink, RefreshCw, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  desktopLocalBrowser,
  type LocalBrowserPage,
  type LocalFileIdentity,
} from "../../../api/desktop";
import ChatLocalBrowserForm from "./ChatLocalBrowserForm";
import styles from "../index.module.less";

export default function ChatLocalBrowser({
  page,
  open,
  pages,
  error,
  busy,
  hasAttachments,
  browse,
  onCancel,
  onChoose,
  onRemove,
  identity,
  instruction,
}: {
  page: LocalBrowserPage | null;
  open: boolean;
  pages: LocalBrowserPage[] | null;
  error: string | null;
  busy: boolean;
  hasAttachments: boolean;
  browse: (action: "open" | "list") => Promise<void>;
  onCancel: () => void;
  onChoose: (page: LocalBrowserPage, activate: boolean) => void;
  onRemove: () => void;
  identity: () => LocalFileIdentity;
  instruction: string;
}) {
  const { t } = useTranslation();
  const [formPage, setFormPage] = useState<LocalBrowserPage>();
  const browser = desktopLocalBrowser();
  const canFill =
    browser?.forms &&
    browser.suggestForm &&
    browser.submitForm &&
    browser.pendingForm &&
    browser.acknowledgeForm;
  const urlCounts = new Map<string, number>();
  for (const item of pages ?? [])
    urlCounts.set(item.url, (urlCounts.get(item.url) ?? 0) + 1);
  const hasDuplicateUrls = urlCounts.size < (pages?.length ?? 0);
  return (
    <>
      {page && (
        <section
          className={styles.localFiles}
          aria-label={t("localBrowser.chatPage")}
        >
          <ul>
            <li>
              <span title={page.url}>{page.title || page.url}</span>
              <button
                type="button"
                disabled={busy}
                aria-label={t("localBrowser.removePage")}
                onClick={onRemove}
              >
                <X size={14} />
              </button>
            </li>
          </ul>
          <p role={hasAttachments ? "status" : undefined}>
            {t(
              hasAttachments
                ? "localBrowser.removeChatAttachments"
                : "localBrowser.chatPageDisclosure",
            )}
          </p>
          {canFill && (
            <Button
              size="small"
              icon={<ClipboardPen size={14} />}
              disabled={busy || hasAttachments}
              onClick={() => setFormPage(page)}
            >
              {t("localBrowser.forms")}
            </Button>
          )}
        </section>
      )}
      {formPage && page === formPage && (
        <ChatLocalBrowserForm
          request={() => ({ ...identity(), page: formPage })}
          initialInstruction={instruction}
          onClose={() => {
            setFormPage(undefined);
            onRemove();
          }}
        />
      )}
      <Modal
        title={t("localBrowser.chatPage")}
        open={open}
        onCancel={() => {
          if (!busy) onCancel();
        }}
        closable={!busy}
        keyboard={!busy}
        maskClosable={!busy}
        footer={null}
      >
        <p>{t("localBrowser.chatLogin")}</p>
        <Space wrap>
          <Button
            disabled={busy}
            icon={<ExternalLink size={14} />}
            onClick={() => void browse("open")}
          >
            {t("localBrowser.open")}
          </Button>
          <Button
            disabled={busy}
            icon={<RefreshCw size={14} />}
            onClick={() => void browse("list")}
          >
            {t("localBrowser.list")}
          </Button>
        </Space>
        {error && <p role="alert">{error}</p>}
        {pages?.length === 0 && <p role="status">{t("localBrowser.noTabs")}</p>}
        {pages && pages.length > 0 && (
          <>
            {hasDuplicateUrls && <p>{t("localBrowser.checkMatchingTabs")}</p>}
            <ul
              style={{
                maxHeight: 240,
                overflow: "auto",
                paddingInlineStart: 20,
              }}
            >
              {pages.map((item, index) => {
                const activate = (urlCounts.get(item.url) ?? 0) > 1;
                const label = item.title
                  ? `${item.title} (${item.url})`
                  : item.url;
                const tabLabel = activate
                  ? t("localBrowser.chatNumberedTab", {
                      number: index + 1,
                      page: label,
                    })
                  : label;
                return (
                  <li key={item.id}>
                    <Button
                      type="link"
                      disabled={busy}
                      onClick={() => onChoose(item, activate)}
                      title={tabLabel}
                      style={{ maxWidth: "100%" }}
                    >
                      <Typography.Text ellipsis>{tabLabel}</Typography.Text>
                    </Button>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </Modal>
    </>
  );
}
