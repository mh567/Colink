import { contextBridge, ipcRenderer } from "electron";
import type {
  DocxCreation,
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
    createDocx: (request: DocxCreation) =>
      ipcRenderer.invoke("colink:local-create-docx", request),
    openDocx: (request: ScopeSession & { id: string }) =>
      ipcRenderer.invoke("colink:local-open-docx", request),
    remove: (id: string) => ipcRenderer.invoke("colink:local-remove", id),
    clear: () => ipcRenderer.invoke("colink:local-clear"),
  },
});

contextBridge.exposeInMainWorld("colinkSetup", {
  state: () => ipcRenderer.invoke("colink:setup"),
  connect: (server: string | null) =>
    ipcRenderer.invoke("colink:connect", server),
});
