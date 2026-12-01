import { Button, Tooltip } from "antd";
import { FileSpreadsheet, FileText, Presentation, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  DocumentFormat,
  LocalArtifact,
  LocalFileScope,
} from "../../../api/desktop";
import styles from "../index.module.less";

const documentIcons = {
  docx: FileText,
  xlsx: FileSpreadsheet,
  pptx: Presentation,
  pdf: FileText,
  ocr: FileText,
} satisfies Record<DocumentFormat, typeof FileText>;

export default function ChatLocalFiles({
  scopes,
  busy,
  error,
  onRemove,
  onCancel,
  creationFormats,
  onCreate,
  onOpenArtifact,
  creationDisabled,
  instructionValid,
  ocrOnly,
  artifacts,
  artifactStatus,
  artifactFormat,
}: {
  scopes: LocalFileScope[];
  busy: boolean;
  error: string | null;
  onRemove: (id: string) => void;
  onCancel: () => void;
  creationFormats: DocumentFormat[];
  onCreate: (format: DocumentFormat) => void;
  onOpenArtifact: (id: string) => void;
  creationDisabled: boolean;
  instructionValid: boolean;
  ocrOnly: boolean;
  artifacts: LocalArtifact[];
  artifactFormat: DocumentFormat;
  artifactStatus: "working" | "cancelling" | "cancelled" | "saved" | null;
}) {
  const { t } = useTranslation();
  const offersOcr = creationFormats.includes("ocr");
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
              ocrOnly || offersOcr
                ? "localFiles.ocrHint"
                : "localFiles.scopeHint",
            )}
          </p>
          {creationFormats.includes("xlsx") && (
            <p>{t("localFiles.visibleSheets")}</p>
          )}
          {offersOcr && creationFormats.includes("pdf") && (
            <p>{t("localFiles.pdfModelHint")}</p>
          )}
          {!busy &&
            creationFormats.map((format) => {
              const Icon = documentIcons[format];
              const needsInstruction = format !== "ocr" && !instructionValid;
              return (
                <Tooltip
                  key={format}
                  title={
                    needsInstruction ? t("localFiles.documentInstruction") : ""
                  }
                >
                  <span>
                    <Button
                      size="small"
                      icon={<Icon size={14} />}
                      disabled={creationDisabled || needsInstruction}
                      onClick={() => onCreate(format)}
                    >
                      {format === "ocr"
                        ? t("localFiles.recognizePdf")
                        : t("localFiles.createArtifact", {
                            format: format.toUpperCase(),
                          })}
                    </Button>
                  </span>
                </Tooltip>
              );
            })}
        </>
      )}
      {artifactStatus && (
        <p role="status">
          {t(`localFiles.artifactStatus.${artifactStatus}`, {
            format:
              artifactFormat === "ocr" ? "TXT" : artifactFormat.toUpperCase(),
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
