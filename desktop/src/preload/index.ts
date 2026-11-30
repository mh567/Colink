import { contextBridge, ipcRenderer } from "electron";
import type {
  DocumentCreation,
  ScopeConsumption,
  ScopeSelection,
  ScopeSession,
} from "../shared/bridge.js";

// Keep this preload self-contained: sandboxed preload cannot require local modules.
contextBridge.exposeInMainWorld("colinkDesktop", {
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
    createPptx: (request: DocumentCreation) =>
      ipcRenderer.invoke("colink:local-create-pptx", request),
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
