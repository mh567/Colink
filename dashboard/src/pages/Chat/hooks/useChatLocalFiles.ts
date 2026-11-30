import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  askLocalMaterial,
  desktopLocalFiles,
  type LocalDocxArtifact,
  type LocalFileScope,
} from "../../../api/desktop";
import {
  AUTH_TOKEN_RENEWED_EVENT,
  getAuthToken,
  UNAUTHORIZED_EVENT,
  type AuthTokenRenewal,
} from "../../../api/request";
import { parseApiError } from "../../../utils/apiError";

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
] as const;

export function useChatLocalFiles(
  agentId: string | null | undefined,
  threadId: string | null | undefined,
) {
  const { t, i18n } = useTranslation();
  const native = desktopLocalFiles();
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
  } | null>(null);
  const [scopes, setScopes] = useState<LocalFileScope[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const artifactToken = useRef(getAuthToken());
  const [savedDocx, setSavedDocx] = useState<
    Record<string, LocalDocxArtifact[]>
  >({});
  const docx =
    getAuthToken() === artifactToken.current ? savedDocx[scopeKey] ?? [] : [];
  const [docxStatus, setDocxStatus] = useState<
    "working" | "cancelling" | "cancelled" | "saved" | null
  >(null);

  const errorMessage = useCallback(
    (cause: unknown) => {
      const message = cause instanceof Error ? cause.message : "";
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
      setBusy(false);
      setError(null);
      setDocxStatus(null);
      if (forgetArtifacts) {
        artifactToken.current = getAuthToken();
        setSavedDocx({});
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
        if (current()) setScopes((previous) => [...previous, ...selected]);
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
      if (!native || pending.current || !scopes.length) return;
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
        try {
          ({ text } = await native.consume({
            ...requestIdentity,
            ids: scopes.map(({ id }) => id),
          }));
        } catch (cause) {
          if (current()) setError(errorMessage(cause));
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
          setLocalAnswer({ key: scopeKey, text: result.text });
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
          pending.current = false;
          setBusy(false);
        }
      }
    },
    [native, scopes, scopeKey, identity, errorMessage, clear, t, threadId],
  );

  const createDocx = async (instruction: string) => {
    if (!native?.createDocx || pending.current || !scopes.length) return;
    const startedAt = revision.current;
    const requestIdentity = identity();
    const current = () =>
      startedAt === revision.current && activeKey.current === scopeKey;
    pending.current = true;
    setBusy(true);
    setError(null);
    setDocxStatus("working");
    try {
      const result = await native.createDocx({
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
          setSavedDocx((previous) => ({
            ...previous,
            [scopeKey]: [...(previous[scopeKey] ?? []), result],
          }));
        }
        setDocxStatus(result ? "saved" : "cancelled");
      }
    } catch (cause) {
      if (current()) {
        setDocxStatus(null);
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

  const openDocx = async (id: string) => {
    if (
      !native?.openDocx ||
      pending.current ||
      !docx.some((file) => file.id === id)
    )
      return;
    const startedAt = revision.current;
    setError(null);
    try {
      await native.openDocx({ ...identity(), id });
    } catch (cause) {
      if (startedAt === revision.current && activeKey.current === scopeKey)
        setError(errorMessage(cause));
    }
  };

  const cancel = () => {
    if (!pending.current || docxStatus === "cancelling") return;
    if (docxStatus !== "working" || !native) {
      clear();
      return;
    }
    const cancelledAt = revision.current;
    setDocxStatus("cancelling");
    void native.clear("scopes").catch((cause: unknown) => {
      if (
        cancelledAt === revision.current &&
        pending.current &&
        activeKey.current === scopeKey
      ) {
        setDocxStatus("working");
        setError(errorMessage(cause));
      }
    });
  };

  const newConversation = () => {
    clear();
    if (!threadId) setDraftRevision((previous) => previous + 1);
  };

  return {
    available: !!native,
    docxAvailable: !!native?.createDocx && !!native.openDocx,
    scopes,
    busy,
    error,
    select,
    remove,
    clear,
    newConversation,
    ask,
    localAnswer:
      localAnswer?.key === scopeKey && getAuthToken() === artifactToken.current
        ? localAnswer.text
        : null,
    docx,
    docxStatus,
    createDocx,
    openDocx,
    cancel,
  };
}
