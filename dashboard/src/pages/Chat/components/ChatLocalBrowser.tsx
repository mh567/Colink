import { Button, Modal, Space, Typography } from "antd";
import { ExternalLink, RefreshCw, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { LocalBrowserPage } from "../../../api/desktop";
import styles from "../index.module.less";

export default function ChatLocalBrowser({
  page,
  open,
  pages,
  error,
  busy,
  browse,
  onCancel,
  onChoose,
  onRemove,
}: {
  page: LocalBrowserPage | null;
  open: boolean;
  pages: LocalBrowserPage[] | null;
  error: string | null;
  busy: boolean;
  browse: (action: "open" | "list") => Promise<void>;
  onCancel: () => void;
  onChoose: (page: LocalBrowserPage) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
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
          <p>{t("localBrowser.chatPageDisclosure")}</p>
        </section>
      )}
      <Modal
        title={t("localBrowser.chatPage")}
        open={open}
        onCancel={onCancel}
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
          <ul
            style={{ maxHeight: 240, overflow: "auto", paddingInlineStart: 20 }}
          >
            {pages.map((item) => (
              <li key={item.id}>
                <Button
                  type="link"
                  disabled={busy}
                  onClick={() => onChoose(item)}
                  title={item.url}
                  style={{ maxWidth: "100%" }}
                >
                  <Typography.Text ellipsis>
                    {item.title ? `${item.title} (${item.url})` : item.url}
                  </Typography.Text>
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Modal>
    </>
  );
}
