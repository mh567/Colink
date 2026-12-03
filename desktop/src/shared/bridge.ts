export interface LocalScope {
  id: string;
  name: string;
  path: string;
  kind: "file" | "directory";
  actions?: readonly LocalFileAction[];
}

export interface ScopeSession {
  accessToken: string;
  agentId: string;
  conversationId: string;
  locale?: "zh" | "en";
}

export interface ScopeSelection extends ScopeSession {
  kind: "files" | "directory";
}

export interface LocalBrowserPage {
  id: string;
  title: string;
  url: string;
  selection: number;
}

export interface LocalBrowserRead extends ScopeSession {
  page: LocalBrowserPage;
}

export interface ScopeConsumption extends ScopeSession {
  ids: string[];
}

export type DocumentFormat = "docx" | "xlsx" | "pptx" | "pdf" | "ocr";
export type LocalFileAction = "ask" | DocumentFormat;

export function artifactExtension(format: DocumentFormat): string {
  return format === "ocr" ? "txt" : format;
}

export interface DocumentCreation extends ScopeConsumption {
  instruction: string;
}

export interface LocalArtifact {
  id: string;
  name: string;
}

export interface LocalContext {
  text: string;
  sources: Array<{ name: string; path: string }>;
}

export const CHANNELS = {
  select: "colink:local-select",
  remove: "colink:local-remove",
  clear: "colink:local-clear",
  consume: "colink:local-consume",
  materialEndpoint: "colink:local-material-endpoint",
  createDocx: "colink:local-create-docx",
  createXlsx: "colink:local-create-xlsx",
  createPptx: "colink:local-create-pptx",
  createPdf: "colink:local-create-pdf",
  recognizePdf: "colink:local-recognize-pdf",
  openDocx: "colink:local-open-docx",
  browserOpen: "colink:browser-open",
  browserList: "colink:browser-list",
  browserActivate: "colink:browser-activate",
  browserRead: "colink:browser-read",
  connect: "colink:connect",
  setup: "colink:setup",
} as const;
