import { Button, Tooltip } from "antd";
import { FileText, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { LocalDocxArtifact, LocalFileScope } from "../../../api/desktop";
import styles from "../index.module.less";

export default function ChatLocalFiles({
  scopes,
  busy,
  error,
  onRemove,
  onCancel,
  onCreateDocx,
  onOpenDocx,
  docxDisabled,
  docx,
  docxStatus,
}: {
  scopes: LocalFileScope[];
  busy: boolean;
  error: string | null;
  onRemove: (id: string) => void;
  onCancel: () => void;
  onCreateDocx?: () => void;
  onOpenDocx: (id: string) => void;
  docxDisabled: boolean;
  docx: LocalDocxArtifact[];
  docxStatus: "working" | "cancelling" | "cancelled" | "saved" | null;
}) {
  const { t } = useTranslation();
  if (!scopes.length && !busy && !error && !docx.length && !docxStatus)
    return null;
  return (
    <section
      className={styles.localFiles}
      aria-label={t("localFiles.action", "Use on this computer")}
    >
      {scopes.length > 0 && (
        <>
          <strong>
            {t("localFiles.scopeTitle", "Local material for this message")}
          </strong>
          <ul>
            {scopes.map((scope) => (
              <li key={scope.id}>
                <span>{scope.path}</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onRemove(scope.id)}
                  aria-label={t("localFiles.remove", "Remove {{name}}", {
                    name: scope.name,
                  })}
                >
                  <X size={14} />
                </button>
              </li>
            ))}
          </ul>
          <p>
            {t(
              "localFiles.scopeHint",
              "Originals stay on this computer. Only the needed text goes to the enterprise model.",
            )}
          </p>
          {onCreateDocx && !busy && (
            <Tooltip
              title={docxDisabled ? t("localFiles.docxInstruction") : ""}
            >
              <span>
                <Button
                  size="small"
                  icon={<FileText size={14} />}
                  disabled={docxDisabled}
                  onClick={onCreateDocx}
                >
                  {t("localFiles.createDocx")}
                </Button>
              </span>
            </Tooltip>
          )}
        </>
      )}
      {docxStatus && (
        <p role="status">{t(`localFiles.docxStatus.${docxStatus}`)}</p>
      )}
      {busy && (
        <button
          type="button"
          onClick={onCancel}
          disabled={docxStatus === "cancelling"}
        >
          {docxStatus === "working" || docxStatus === "cancelling"
            ? t("localFiles.cancelDocx")
            : t("localFiles.cancel")}
        </button>
      )}
      {docx.map((file) => (
        <Button
          key={file.id}
          size="small"
          icon={<FileText size={14} />}
          onClick={() => onOpenDocx(file.id)}
          disabled={busy}
        >
          {t("localFiles.openDocx", { name: file.name })}
        </Button>
      ))}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
