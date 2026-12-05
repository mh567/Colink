import { contextBridge, ipcRenderer } from "electron";
import type {
  BrowserFormAcknowledgment,
  BrowserFormSubmission,
  BrowserFormSuggestion,
  DocumentCreation,
  LocalArtifact,
  LocalBrowserRead,
  ScopeConsumption,
  ScopeSelection,
  ScopeSession,
} from "../shared/bridge.js";

// Keep this preload self-contained: sandboxed preload cannot require local modules.
contextBridge.exposeInMainWorld("colinkDesktop", {
  localBrowser: {
    open: (request: ScopeSession) =>
      ipcRenderer.invoke("colink:browser-open", request),
    list: (request: ScopeSession) =>
      ipcRenderer.invoke("colink:browser-list", request),
    activate: (request: LocalBrowserRead, foreground?: boolean) =>
      ipcRenderer.invoke("colink:browser-activate", request, foreground),
    read: (request: LocalBrowserRead) =>
      ipcRenderer.invoke("colink:browser-read", request),
    forms: (request: LocalBrowserRead) =>
      ipcRenderer.invoke("colink:browser-forms", request),
    suggestForm: (request: BrowserFormSuggestion) =>
      ipcRenderer.invoke("colink:browser-suggest-form", request),
    submitForm: (request: BrowserFormSubmission) =>
      ipcRenderer.invoke("colink:browser-submit-form", request),
    pendingForm: (request: LocalBrowserRead) =>
      ipcRenderer.invoke("colink:browser-pending-form", request),
    acknowledgeForm: (request: BrowserFormAcknowledgment) =>
      ipcRenderer.invoke("colink:browser-acknowledge-form", request),
  },
  localFiles: {
    select: (request: ScopeSelection) =>
      ipcRenderer.invoke("colink:local-select", request),
    consume: (request: ScopeConsumption) =>
      ipcRenderer.invoke("colink:local-consume", request),
    materialEndpoint: (agentId: string) =>
      ipcRenderer.invoke("colink:local-material-endpoint", agentId),
    createDocx: (request: DocumentCreation) =>
      ipcRenderer.invoke("colink:local-create-docx", request),
    createXlsx: (request: DocumentCreation) =>
      ipcRenderer.invoke("colink:local-create-xlsx", request),
    createPptx: async (request: DocumentCreation) => {
      const result: LocalArtifact | { invalidCsv: string } | null =
        await ipcRenderer.invoke("colink:local-create-pptx", request);
      if (result && "invalidCsv" in result)
        throw new Error(`LOCAL_PPTX_INVALID_CSV:${result.invalidCsv}`);
      return result;
    },
    createPdf: (request: DocumentCreation) =>
      ipcRenderer.invoke("colink:local-create-pdf", request),
    recognizePdf: (request: ScopeConsumption) =>
      ipcRenderer.invoke("colink:local-recognize-pdf", request),
    openArtifact: (request: ScopeSession & { id: string }) =>
      ipcRenderer.invoke("colink:local-open-docx", request),
    openDocx: (request: ScopeSession & { id: string }) =>
      ipcRenderer.invoke("colink:local-open-docx", request),
    remove: (id: string) => ipcRenderer.invoke("colink:local-remove", id),
    clear: (mode?: "scopes") => ipcRenderer.invoke("colink:local-clear", mode),
  },
});

contextBridge.exposeInMainWorld("colinkSetup", {
  state: () => ipcRenderer.invoke("colink:setup"),
  connect: (server: string | null) =>
    ipcRenderer.invoke("colink:connect", server),
});
