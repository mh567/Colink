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

export interface BrowserFormTarget {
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

export type BrowserFormValue = string | boolean;

export interface BrowserFormField {
  id: string;
  label: string;
  type: "text" | "textarea" | "radio" | "checkbox" | "select";
  value: BrowserFormValue;
  options: { label: string; value: string }[];
}

export interface BrowserFormSuggestion extends LocalBrowserRead {
  formId: string;
  submitId: string;
  instruction: string;
}

export interface BrowserFormSubmission extends LocalBrowserRead {
  review: number;
}

export interface BrowserFormReceipt {
  id: string;
  destination: string;
}

export interface BrowserFormAcknowledgment extends LocalBrowserRead {
  receiptId: string;
}

export interface BrowserFormReview {
  id: number;
  form: string;
  destination: BrowserFormTarget;
  changes: {
    label: string;
    before: BrowserFormValue;
    after: BrowserFormValue;
  }[];
}

export type BrowserFormOutcome =
  | "action_sent"
  | "outcome_unknown"
  | "stale"
  | "cancelled";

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
  browserForms: "colink:browser-forms",
  browserSuggestForm: "colink:browser-suggest-form",
  browserSubmitForm: "colink:browser-submit-form",
  browserAcknowledgeForm: "colink:browser-acknowledge-form",
  browserPendingForm: "colink:browser-pending-form",
  connect: "colink:connect",
  setup: "colink:setup",
} as const;
