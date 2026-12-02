import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  askLocalMaterial,
  desktopLocalBrowser,
  desktopLocalFiles,
  type DesktopLocalFiles,
  type DocumentFormat,
  type LocalArtifact,
  type LocalBrowserPage,
  type LocalFileAction,
  type LocalFileScope,
} from "../../../api/desktop";
import {
  AUTH_TOKEN_RENEWED_EVENT,
  getAuthToken,
  UNAUTHORIZED_EVENT,
  type AuthTokenRenewal,
} from "../../../api/request";
import { parseApiError } from "../../../utils/apiError";

function browserErrorCode(cause: unknown): string {
  return (
    (cause instanceof Error
      ? /\bBROWSER_[A-Z_]+\b/.exec(cause.message)?.[0]
      : undefined) ?? "BROWSER_TASK_FAILED"
  );
}

const ERROR_CODES = [
  "LOCAL_SCOPE_INVALID",
  "LOCAL_SCOPE_REVOKED",
  "LOCAL_SCOPE_IDENTITY_CHANGED",
  "LOCAL_SCOPE_AUTH_FAILED",
  "LOCAL_SCOPE_UNSUPPORTED_FILE",
  "LOCAL_SCOPE_LIMIT",
  "LOCAL_SCOPE_UNSAFE_PATH",
  "LOCAL_SCOPE_READ_FAILED",
  "LOCAL_SCOPE_EMPTY",
  "LOCAL_DOCX_EXISTS",
  "LOCAL_DOCX_SAVE_FAILED",
  "LOCAL_DOCX_OPEN_FAILED",
  "LOCAL_DOCX_INVALID_FILE",
  "LOCAL_DOCX_RUNTIME_MISSING",
  "LOCAL_DOCX_GENERATION_FAILED",
  "LOCAL_XLSX_EXISTS",
  "LOCAL_XLSX_SAVE_FAILED",
  "LOCAL_XLSX_OPEN_FAILED",
  "LOCAL_XLSX_INVALID_FILE",
  "LOCAL_XLSX_RUNTIME_MISSING",
  "LOCAL_XLSX_GENERATION_FAILED",
  "LOCAL_PPTX_EXISTS",
  "LOCAL_PPTX_SAVE_FAILED",
  "LOCAL_PPTX_OPEN_FAILED",
  "LOCAL_PPTX_INVALID_FILE",
  "LOCAL_PPTX_UNSUPPORTED_CHART",
  "LOCAL_PPTX_INVALID_REPORT",
  "LOCAL_PPTX_RUNTIME_MISSING",
  "LOCAL_PPTX_GENERATION_FAILED",
  "LOCAL_PDF_EXISTS",
  "LOCAL_PDF_SAVE_FAILED",
  "LOCAL_PDF_OPEN_FAILED",
  "LOCAL_PDF_INVALID_FILE",
  "LOCAL_PDF_SOURCE_LIMIT",
  "LOCAL_PDF_RUNTIME_MISSING",
  "LOCAL_PDF_UNSUPPORTED_GLYPH",
  "LOCAL_PDF_GENERATION_FAILED",
  "LOCAL_OCR_EXISTS",
  "LOCAL_OCR_SAVE_FAILED",
  "LOCAL_OCR_OPEN_FAILED",
  "LOCAL_OCR_INVALID_FILE",
  "LOCAL_OCR_ENCRYPTED_FILE",
  "LOCAL_OCR_RUNTIME_MISSING",
  "LOCAL_OCR_SOURCE_LIMIT",
  "LOCAL_OCR_NO_TEXT",
  "LOCAL_OCR_RECOGNITION_FAILED",
  "LOCAL_OCR_TIMEOUT",
] as const;

export function useChatLocalFiles(
  agentId: string | null | undefined,
  threadId: string | null | undefined,
) {
  const { t, i18n } = useTranslation();
  const native = desktopLocalFiles();
  const browser = desktopLocalBrowser();
  const open = native?.openArtifact ?? native?.openDocx;
  const recognize = native?.openArtifact ? native.recognizePdf : undefined;
  const createByFormat: Record<
    DocumentFormat,
    DesktopLocalFiles["createDocx"]
  > = {
    docx: open ? native?.createDocx : undefined,
    xlsx: native?.openArtifact ? native.createXlsx : undefined,
    pptx: native?.openArtifact ? native.createPptx : undefined,
    pdf: native?.openArtifact ? native.createPdf : undefined,
    ocr: recognize
      ? ({ instruction: _instruction, ...selection }) => recognize(selection)
      : undefined,
  };
  const [draftRevision, setDraftRevision] = useState(0);
  const conversationId = useMemo(() => {
    if (threadId || !native) return threadId ?? "";
    // HTTP intranet pages do not expose randomUUID, but support getRandomValues.
    const id =
      crypto.randomUUID?.() ??
      Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
    return `draft:${id}`;
  }, [native, threadId, draftRevision]);
  const scopeKey = JSON.stringify([agentId ?? "", conversationId]);
  const activeKey = useRef(scopeKey);
  activeKey.current = scopeKey;
  const revision = useRef(0);
  const pending = useRef(false);
  const localAnswerController = useRef<AbortController | null>(null);
  const [localAnswer, setLocalAnswer] = useState<{
    key: string;
    text: string;
    page?: LocalBrowserPage;
    incomplete?: boolean;
  } | null>(null);
  const [page, setPage] = useState<LocalBrowserPage | null>(null);
  const [browserPicker, setBrowserPicker] = useState(false);
  const [browserPages, setBrowserPages] = useState<LocalBrowserPage[] | null>(
    null,
  );
  const [browserError, setBrowserError] = useState<string | null>(null);
  const [scopes, setScopes] = useState<LocalFileScope[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const artifactToken = useRef(getAuthToken());
  const [artifactsByScope, setArtifactsByScope] = useState<
    Record<string, LocalArtifact[]>
  >({});
  const artifacts =
    getAuthToken() === artifactToken.current
      ? artifactsByScope[scopeKey] ?? []
      : [];
  const [artifactFormat, setArtifactFormat] = useState<DocumentFormat>("docx");
  const [artifactStatus, setArtifactStatus] = useState<
    "working" | "cancelling" | "cancelled" | "saved" | null
  >(null);

  const errorMessage = useCallback(
    (cause: unknown) => {
      const message = cause instanceof Error ? cause.message : "";
      const csvError = "LOCAL_PPTX_INVALID_CSV:";
      if (message.startsWith(csvError))
        return t("localFiles.errors.LOCAL_PPTX_INVALID_CSV", {
          name: message.slice(csvError.length),
        });
      const code = ERROR_CODES.find((item) =>
        new RegExp(`\\b${item}\\b`).test(message),
      );
      return t(`localFiles.errors.${code ?? "LOCAL_SCOPE_READ_FAILED"}`);
    },
    [t],
  );
  const latestErrorMessage = useRef(errorMessage);
  latestErrorMessage.current = errorMessage;

  const clear = useCallback(
    (forgetArtifacts = false) => {
      const clearedAt = ++revision.current;
      localAnswerController.current?.abort();
      pending.current = false;
      setScopes([]);
      setPage(null);
      setBrowserPicker(false);
      setBrowserPages(null);
      setBrowserError(null);
      setBusy(false);
      setError(null);
      setArtifactStatus(null);
      if (forgetArtifacts) {
        artifactToken.current = getAuthToken();
        setArtifactsByScope({});
        setLocalAnswer(null);
      }
      void native
        ?.clear(forgetArtifacts ? undefined : "scopes")
        .catch((cause: unknown) => {
          if (clearedAt === revision.current)
            setError(latestErrorMessage.current(cause));
        });
    },
    [native],
  );

  useEffect(() => {
    clear(artifactToken.current !== getAuthToken());
    setLocalAnswer(null);
    return () => {
      revision.current += 1;
      localAnswerController.current?.abort();
      pending.current = false;
      void native?.clear("scopes").catch(() => undefined);
    };
  }, [scopeKey, native, clear]);

  useEffect(() => {
    const revoke = () => clear(true);
    const offline = () => clear();
    const onRenewedToken = (event: Event) => {
      const renewal = (event as CustomEvent<AuthTokenRenewal>).detail;
      if (renewal?.previousToken === artifactToken.current)
        artifactToken.current = renewal.accessToken;
    };
    const onStorage = () => {
      if (artifactToken.current !== getAuthToken()) revoke();
    };
    window.addEventListener(UNAUTHORIZED_EVENT, revoke);
    window.addEventListener("offline", offline);
    window.addEventListener("pagehide", revoke);
    window.addEventListener("storage", onStorage);
    window.addEventListener(AUTH_TOKEN_RENEWED_EVENT, onRenewedToken);
    return () => {
      void native?.clear().catch(() => undefined);
      window.removeEventListener(UNAUTHORIZED_EVENT, revoke);
      window.removeEventListener("offline", offline);
      window.removeEventListener("pagehide", revoke);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(AUTH_TOKEN_RENEWED_EVENT, onRenewedToken);
    };
  }, [native, clear]);

  const identity = useCallback(
    () => ({
      accessToken: getAuthToken(),
      agentId: agentId ?? "",
      conversationId,
      locale: i18n.language.startsWith("zh")
        ? ("zh" as const)
        : ("en" as const),
    }),
    [agentId, conversationId, i18n.language],
  );

  const select = useCallback(
    async (kind: "files" | "directory") => {
      if (!native || pending.current) return;
      const startedAt = revision.current;
      const current = () =>
        startedAt === revision.current && activeKey.current === scopeKey;
      pending.current = true;
      setBusy(true);
      setError(null);
      try {
        const selected = await native.select({ ...identity(), kind });
        if (current() && selected.length) {
          setPage(null);
          setScopes((previous) => [...previous, ...selected]);
        }
      } catch (cause) {
        if (current()) {
          clear();
          setError(errorMessage(cause));
        }
      } finally {
        if (current()) {
          pending.current = false;
          setBusy(false);
        }
      }
    },
    [native, scopeKey, identity, errorMessage, clear],
  );

  const browserErrorMessage = useCallback(
    (cause: unknown) => {
      const code = browserErrorCode(cause);
      if (code === "BROWSER_NOT_AUTHORIZED")
        return t("localBrowser.chatNotAuthorized");
      return t(`localBrowser.errors.${code}`, {
        defaultValue: t("localBrowser.errors.BROWSER_TASK_FAILED"),
      });
    },
    [t],
  );

  const browse = async (action: "open" | "list") => {
    if (!browser || pending.current) return;
    const startedAt = revision.current;
    const request = identity();
    const current = () =>
      startedAt === revision.current &&
      activeKey.current === scopeKey &&
      getAuthToken() === request.accessToken;
    pending.current = true;
    setBusy(true);
    setBrowserError(null);
    setPage(null);
    try {
      if (action === "open") {
        await browser.open(request);
        if (current()) setBrowserPages(null);
      } else {
        const tabs = await browser.list(request);
        if (current()) setBrowserPages(tabs);
      }
    } catch (cause) {
      if (current()) {
        setBrowserPages(null);
        setBrowserError(browserErrorMessage(cause));
      }
    } finally {
      if (startedAt === revision.current && activeKey.current === scopeKey) {
        pending.current = false;
        setBusy(false);
      }
    }
  };

  const choosePage = async (selected: LocalBrowserPage, activate: boolean) => {
    if (!native || pending.current) return;
    const startedAt = revision.current;
    setError(null);
    setBrowserError(null);
    pending.current = true;
    setBusy(true);
    try {
      if (activate) {
        if (!browser?.activate) {
          setBrowserError(t("localBrowser.updateToCheckTabs"));
          return;
        }
        try {
          await browser.activate({ ...identity(), page: selected });
        } catch (cause) {
          if (startedAt === revision.current && activeKey.current === scopeKey)
            setBrowserError(browserErrorMessage(cause));
          return;
        }
        if (startedAt !== revision.current || activeKey.current !== scopeKey)
          return;
      }
      for (const { id } of scopes) await native.remove(id);
      if (startedAt !== revision.current || activeKey.current !== scopeKey)
        return;
      setScopes([]);
      setPage(selected);
      setBrowserPicker(false);
    } catch (cause) {
      if (startedAt === revision.current && activeKey.current === scopeKey) {
        clear();
        setError(errorMessage(cause));
      }
    } finally {
      if (startedAt === revision.current && activeKey.current === scopeKey) {
        pending.current = false;
        setBusy(false);
      }
    }
  };

  const remove = useCallback(
    async (id: string) => {
      if (!native || pending.current) return;
      const startedAt = revision.current;
      const current = () =>
        startedAt === revision.current && activeKey.current === scopeKey;
      pending.current = true;
      setBusy(true);
      try {
        await native.remove(id);
        if (current()) {
          setScopes((previous) => previous.filter((scope) => scope.id !== id));
        }
      } catch (cause) {
        if (current()) {
          clear();
          setError(errorMessage(cause));
        }
      } finally {
        if (current()) {
          pending.current = false;
          setBusy(false);
        }
      }
    },
    [native, scopeKey, clear, errorMessage],
  );

  const ask = useCallback(
    async (
      instruction: string,
      attachments: string[],
      onAnswered: () => void,
    ) => {
      if (!native || pending.current || (!scopes.length && !page)) return;
      if (page && attachments.length) {
        setError(t("localBrowser.removeChatAttachments"));
        return;
      }
      if (!native.materialEndpoint) {
        setError(t("localFiles.errors.LOCAL_SCOPE_UPDATE_REQUIRED"));
        return;
      }
      const startedAt = revision.current;
      const controller = new AbortController();
      localAnswerController.current = controller;
      const current = () =>
        startedAt === revision.current && activeKey.current === scopeKey;
      pending.current = true;
      setBusy(true);
      setError(null);
      const requestIdentity = identity();
      let acceptedToken = requestIdentity.accessToken;
      const onRenewedToken = (event: Event) => {
        const renewal = (event as CustomEvent<AuthTokenRenewal>).detail;
        if (renewal?.previousToken === acceptedToken)
          acceptedToken = renewal.accessToken;
      };
      const sameLogin = () => {
        if (getAuthToken() === acceptedToken) return true;
        clear();
        setLocalAnswer(null);
        setError(t("localFiles.errors.LOCAL_SCOPE_IDENTITY_CHANGED"));
        return false;
      };
      window.addEventListener(AUTH_TOKEN_RENEWED_EVENT, onRenewedToken);
      try {
        let text: string;
        let incomplete: boolean | undefined;
        try {
          if (page && browser) {
            const result = await browser.read({ ...requestIdentity, page });
            if (!result) return;
            ({ text, incomplete } = result);
          } else {
            ({ text } = await native.consume({
              ...requestIdentity,
              ids: scopes.map(({ id }) => id),
            }));
          }
        } catch (cause) {
          if (current())
            setError(page ? browserErrorMessage(cause) : errorMessage(cause));
          return;
        }
        if (!current() || controller.signal.aborted || !sameLogin()) return;
        const endpoint = await native.materialEndpoint(requestIdentity.agentId);
        if (!current() || controller.signal.aborted || !sameLogin()) return;
        const result = await askLocalMaterial(
          endpoint,
          acceptedToken,
          { instruction, text, thread_id: threadId || null, attachments },
          controller.signal,
          requestIdentity.locale,
        );
        if (current() && !controller.signal.aborted && sameLogin()) {
          setLocalAnswer({
            key: scopeKey,
            text: result.text,
            page: page ?? undefined,
            incomplete,
          });
          onAnswered();
        }
      } catch (cause) {
        if (current() && !controller.signal.aborted && sameLogin()) {
          const parsed = parseApiError(cause);
          setError(
            parsed?.message ?? t("apiErrors.LOCAL_MATERIAL_QUERY_FAILED"),
          );
        }
      } finally {
        window.removeEventListener(AUTH_TOKEN_RENEWED_EVENT, onRenewedToken);
        if (localAnswerController.current === controller)
          localAnswerController.current = null;
        if (current()) {
          setScopes([]);
          setPage(null);
          pending.current = false;
          setBusy(false);
        }
      }
    },
    [
      native,
      scopes,
      page,
      browser,
      scopeKey,
      identity,
      errorMessage,
      browserErrorMessage,
      clear,
      t,
      threadId,
    ],
  );

  const createArtifact = async (
    format: DocumentFormat,
    instruction: string,
  ) => {
    const create = createByFormat[format];
    if (!create || pending.current || !scopes.length) return;
    const startedAt = revision.current;
    const requestIdentity = identity();
    const current = () =>
      startedAt === revision.current && activeKey.current === scopeKey;
    pending.current = true;
    setBusy(true);
    setError(null);
    setArtifactFormat(format);
    setArtifactStatus("working");
    try {
      const result = await create({
        ...requestIdentity,
        ids: scopes.map(({ id }) => id),
        instruction,
      });
      if (current()) {
        if (getAuthToken() !== artifactToken.current) {
          clear(true);
          setError(t("localFiles.errors.LOCAL_SCOPE_IDENTITY_CHANGED"));
          return;
        }
        if (result) {
          setArtifactsByScope((previous) => ({
            ...previous,
            [scopeKey]: [...(previous[scopeKey] ?? []), result],
          }));
        }
        setArtifactStatus(result ? "saved" : "cancelled");
      }
    } catch (cause) {
      if (current()) {
        setArtifactStatus(null);
        setError(errorMessage(cause));
      }
    } finally {
      if (current()) {
        setScopes([]);
        pending.current = false;
        setBusy(false);
      }
    }
  };

  const openArtifact = async (id: string) => {
    if (!open || pending.current || !artifacts.some((file) => file.id === id))
      return;
    const startedAt = revision.current;
    setError(null);
    try {
      await open({ ...identity(), id });
    } catch (cause) {
      if (startedAt === revision.current && activeKey.current === scopeKey)
        setError(errorMessage(cause));
    }
  };

  const cancel = () => {
    if (!pending.current || artifactStatus === "cancelling") return;
    if (artifactStatus !== "working" || !native) {
      clear();
      return;
    }
    const cancelledAt = revision.current;
    setArtifactStatus("cancelling");
    void native.clear("scopes").catch((cause: unknown) => {
      if (
        cancelledAt === revision.current &&
        pending.current &&
        activeKey.current === scopeKey
      ) {
        setArtifactStatus("working");
        setError(errorMessage(cause));
      }
    });
  };

  const newConversation = () => {
    clear();
    if (!threadId) setDraftRevision((previous) => previous + 1);
  };

  const supports = (action: LocalFileAction) =>
    scopes.every(
      (scope) =>
        scope.kind === "directory" ||
        // Earlier desktop clients only offered local text and DOCX files.
        (scope.actions?.includes(action) ??
          (action === "ask" || action === "docx")),
    );
  const canAsk = supports("ask");
  const availableFormats = (
    Object.keys(createByFormat) as DocumentFormat[]
  ).filter((format) => Boolean(createByFormat[format]));
  const documentFormats = availableFormats.filter((format) => format !== "ocr");
  const creationFormats = availableFormats.filter(
    (format) =>
      supports(format) &&
      (format !== "ocr" || (scopes.length === 1 && scopes[0]?.kind === "file")),
  );
  const answer =
    localAnswer?.key === scopeKey && getAuthToken() === artifactToken.current
      ? localAnswer
      : null;

  return {
    available: !!native,
    ocrAvailable: Boolean(recognize),
    canAsk,
    incompatible: !canAsk && creationFormats.length === 0,
    documentFormats,
    creationFormats,
    scopes,
    page,
    browserAvailable: Boolean(
      browser && agentId && !agentId.startsWith("bridge:"),
    ),
    browserPicker,
    browserPages,
    browserError,
    browse,
    openBrowserPicker: () => {
      setBrowserError(null);
      setBrowserPages(null);
      setBrowserPicker(true);
    },
    closeBrowserPicker: () => setBrowserPicker(false),
    choosePage,
    removePage: () => setPage(null),
    busy,
    error,
    select,
    remove,
    clear,
    newConversation,
    ask,
    localAnswer: answer?.text ?? null,
    localAnswerPage: answer?.page,
    localAnswerIncomplete: answer?.incomplete,
    artifacts,
    artifactStatus,
    artifactFormat,
    createArtifact,
    openArtifact,
    cancel,
  };
}
