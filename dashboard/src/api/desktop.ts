import { applyRenewedAccessToken } from "./request";

export type DocumentFormat = "docx" | "xlsx" | "pptx" | "pdf" | "ocr";
export type LocalFileAction = "ask" | DocumentFormat;

export interface LocalFileScope {
  id: string;
  name: string;
  path: string;
  kind: "file" | "directory";
  actions?: readonly LocalFileAction[];
}

export interface LocalFileIdentity {
  accessToken: string;
  agentId: string;
  conversationId: string;
  locale: "zh" | "en";
}

export interface LocalArtifact {
  id: string;
  name: string;
}

export interface LocalBrowserPage {
  id: string;
  title: string;
  url: string;
  selection: number;
}

interface BrowserFormTarget {
  id: string;
  label: string;
  action_url: string;
  method: string;
  target: string;
}

export interface BrowserForm {
  id: string;
  label: string;
  submitters: BrowserFormTarget[];
}

export type BrowserFormOutcome =
  | "action_sent"
  | "outcome_unknown"
  | "stale"
  | "cancelled";

export interface BrowserFormReview {
  id: number;
  form: string;
  destination: BrowserFormTarget;
  changes: {
    label: string;
    before: string | boolean;
    after: string | boolean;
  }[];
}

export type LocalBrowserRead = LocalFileIdentity & { page: LocalBrowserPage };

export interface BrowserFormReceipt {
  id: string;
  destination: string;
}

interface DesktopLocalBrowser {
  open(request: LocalFileIdentity): Promise<void>;
  list(request: LocalFileIdentity): Promise<LocalBrowserPage[]>;
  activate?(
    request: LocalFileIdentity & { page: LocalBrowserPage },
    foreground?: boolean,
  ): Promise<void>;
  read(
    request: LocalFileIdentity & { page: LocalBrowserPage },
  ): Promise<{ text: string; incomplete: boolean } | null>;
  forms?(request: LocalBrowserRead): Promise<BrowserForm[]>;
  suggestForm?(
    request: LocalBrowserRead & {
      formId: string;
      submitId: string;
      instruction: string;
    },
  ): Promise<BrowserFormReview>;
  submitForm?(
    request: LocalBrowserRead & { review: number },
  ): Promise<BrowserFormOutcome>;
  pendingForm?(
    request: LocalBrowserRead,
  ): Promise<BrowserFormReceipt | undefined>;
  acknowledgeForm?(
    request: LocalBrowserRead & { receiptId: string },
  ): Promise<void>;
}

export interface DesktopLocalFiles {
  select(
    request: LocalFileIdentity & { kind: "files" | "directory" },
  ): Promise<LocalFileScope[]>;
  remove(id: string): Promise<void>;
  clear(mode?: "scopes"): Promise<void>;
  consume(request: LocalFileIdentity & { ids: string[] }): Promise<{
    text: string;
    sources: Array<{ name: string; path: string }>;
  }>;
  materialEndpoint?(agentId: string): Promise<string>;
  createDocx?(
    request: LocalFileIdentity & { ids: string[]; instruction: string },
  ): Promise<LocalArtifact | null>;
  createXlsx?: DesktopLocalFiles["createDocx"];
  createPptx?: DesktopLocalFiles["createDocx"];
  createPdf?: DesktopLocalFiles["createDocx"];
  recognizePdf?(
    request: LocalFileIdentity & { ids: string[] },
  ): Promise<LocalArtifact | null>;
  openArtifact?(request: LocalFileIdentity & { id: string }): Promise<void>;
  openDocx?(request: LocalFileIdentity & { id: string }): Promise<void>;
}

declare global {
  interface Window {
    colinkDesktop?: {
      localFiles: DesktopLocalFiles;
      localBrowser?: DesktopLocalBrowser;
    };
  }
}

export function desktopLocalFiles(): DesktopLocalFiles | undefined {
  return window.colinkDesktop?.localFiles;
}

export function desktopLocalBrowser(): DesktopLocalBrowser | undefined {
  return window.colinkDesktop?.localBrowser;
}

export async function askLocalMaterial(
  endpoint: string,
  accessToken: string,
  body: {
    instruction: string;
    text: string;
    thread_id: string | null;
    attachments: string[];
  },
  signal: AbortSignal,
  locale: LocalFileIdentity["locale"],
): Promise<{ text: string }> {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    "Accept-Language": locale,
  };
  const response = await fetch(endpoint, {
    method: "POST",
    body: JSON.stringify(body),
    headers,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal,
  });
  if (!response.ok) throw new Error(await response.text());
  applyRenewedAccessToken(response, headers);
  return (await response.json()) as { text: string };
}
