import { Button, Tooltip } from "antd";
import { FileSpreadsheet, FileText, Presentation, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  DocumentFormat,
  LocalArtifact,
  LocalFileScope,
} from "../../../api/desktop";
import styles from "../index.module.less";

export default function ChatLocalFiles({
  scopes,
  busy,
  error,
  onRemove,
  onCancel,
  onCreateDocx,
  onCreateXlsx,
  onCreatePptx,
  onOpenArtifact,
  creationDisabled,
  artifacts,
  artifactStatus,
  artifactFormat,
}: {
  scopes: LocalFileScope[];
  busy: boolean;
  error: string | null;
  onRemove: (id: string) => void;
  onCancel: () => void;
  onCreateDocx?: () => void;
  onCreateXlsx?: () => void;
  onCreatePptx?: () => void;
  onOpenArtifact: (id: string) => void;
  creationDisabled: boolean;
  artifacts: LocalArtifact[];
  artifactFormat: DocumentFormat;
  artifactStatus: "working" | "cancelling" | "cancelled" | "saved" | null;
}) {
  const { t } = useTranslation();
  if (!scopes.length && !busy && !error && !artifacts.length && !artifactStatus)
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
          {onCreateXlsx && <p>{t("localFiles.visibleSheets")}</p>}
          {[
            {
              label: "localFiles.createDocx",
              create: onCreateDocx,
              Icon: FileText,
            },
            {
              label: "localFiles.createXlsx",
              create: onCreateXlsx,
              Icon: FileSpreadsheet,
            },
            {
              label: "localFiles.createPptx",
              create: onCreatePptx,
              Icon: Presentation,
            },
          ].map(({ label, create, Icon }) =>
            create && !busy ? (
              <Tooltip
                key={label}
                title={
                  creationDisabled ? t("localFiles.documentInstruction") : ""
                }
              >
                <span>
                  <Button
                    size="small"
                    icon={<Icon size={14} />}
                    disabled={creationDisabled}
                    onClick={create}
                  >
                    {t(label)}
                  </Button>
                </span>
              </Tooltip>
            ) : null,
          )}
        </>
      )}
      {artifactStatus && (
        <p role="status">
          {t(`localFiles.artifactStatus.${artifactStatus}`, {
            format: artifactFormat.toUpperCase(),
          })}
        </p>
      )}
      {busy && (
        <button
          type="button"
          onClick={onCancel}
          disabled={artifactStatus === "cancelling"}
        >
          {artifactStatus === "working" || artifactStatus === "cancelling"
            ? t("localFiles.cancelDocx")
            : t("localFiles.cancel")}
        </button>
      )}
      {artifacts.map((file) => (
        <Button
          key={file.id}
          size="small"
          icon={<FileText size={14} />}
          onClick={() => onOpenArtifact(file.id)}
          disabled={busy}
        >
          {t("localFiles.openDocx", { name: file.name })}
        </Button>
      ))}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
