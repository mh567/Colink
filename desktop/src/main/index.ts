import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  net,
  shell,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from "electron";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  artifactExtension,
  CHANNELS,
  type BrowserFormAcknowledgment,
  type BrowserFormSubmission,
  type BrowserFormSuggestion,
  type DocumentCreation,
  type LocalBrowserRead,
  type ScopeConsumption,
  type ScopeSelection,
  type ScopeSession,
} from "../shared/bridge.js";
import { desktopLocale, desktopUpdateMessage } from "../shared/locales.js";
import { createDataPaths, type DataPaths } from "./data-paths.js";
import { readConnection, saveConnection } from "./connection-store.js";
import {
  browserSubmissionReceipt,
  LocalBrowser,
  startBrowserWorker,
} from "./local-browser.js";
import {
  InvalidPptxCsv,
  LocalFiles,
  localFileExtensions,
} from "./local-files.js";
import {
  documentCodec,
  documentRuntime,
  publishDocument,
  recognizePdf,
  requestDocumentText,
} from "./local-document.js";
import {
  buildSidecarEnv,
  ensureWizardPassword,
  portableLaunch,
  reserveRandomPort,
  SidecarSupervisor,
} from "./sidecar.js";
import { normalizeServerURL, trustedPage, verifySession } from "./trust.js";
import { checkForUpdate } from "./update/update-coordinator.js";
import { downloadInstaller } from "./update/download.js";
import {
  handOffInstaller,
  installUpdate,
  launchDetachedInstaller,
} from "./update/installer.js";

app.setName("Colink");
app.enableSandbox();

let window: BrowserWindow | undefined;
let paths: DataPaths;
let server: string | undefined;
let savedServer: string | null = null;
let sidecar: SidecarSupervisor | undefined;
let connecting = false;
let quitting = false;
let updating = false;
let updateAbort: AbortController | undefined;
let setupError = "";
const setupPage = pathToFileURL(
  join(__dirname, "../../renderer/connect.html"),
).href;
const local = new LocalFiles(async (session) => {
  if (!server) throw new Error("LOCAL_SCOPE_AUTH_FAILED");
  return verifySession(server, session, net.fetch as typeof fetch);
});
const browser = new LocalBrowser(
  async (session) => {
    if (!server) throw new Error("BROWSER_NOT_AUTHORIZED");
    return verifySession(
      server,
      session,
      net.fetch as typeof fetch,
      "local_browser",
    );
  },
  () => startBrowserWorker(portableRoot(), paths.root),
  (userId) =>
    browserSubmissionReceipt(
      paths.root,
      server!,
      userId,
      sidecar !== undefined,
    ),
);

function clearLocalAccess(keepBrowser = false): void {
  if (keepBrowser) local.clearScopes();
  else local.clear();
  browser.clear(keepBrowser);
}
const copy = (): ReturnType<typeof desktopLocale> =>
  desktopLocale(app.getLocale());
const appIcon = join(
  app.getAppPath(),
  "build",
  process.platform === "win32"
    ? "windows/icon.ico"
    : process.platform === "darwin"
    ? "appicon-macos.png"
    : "appicon.png",
);

function portableRoot(): string {
  const platform = `${
    process.platform === "win32" ? "windows" : process.platform
  }-${process.arch === "x64" ? "amd64" : process.arch}`;
  return app.isPackaged
    ? join(process.resourcesPath, "portable")
    : join(app.getAppPath(), "../portable/release", `Octop-${platform}`);
}

function sender(event: IpcMainInvokeEvent, setup = false): void {
  if (
    !window ||
    event.sender !== window.webContents ||
    event.senderFrame !== window.webContents.mainFrame
  )
    throw new Error("LOCAL_SCOPE_AUTH_FAILED");
  const url = event.senderFrame.url;
  if (setup ? url !== setupPage : !server || !trustedPage(url, server))
    throw new Error("LOCAL_SCOPE_AUTH_FAILED");
}

async function showSetup(error = ""): Promise<void> {
  clearLocalAccess();
  server = undefined;
  setupError = error;
  if (window && !window.isDestroyed()) await window.loadURL(setupPage);
}

async function stopSidecar(): Promise<{ stopped: true }> {
  const child = sidecar;
  if (!child) return { stopped: true };
  const result = await child.stop();
  if (sidecar === child) sidecar = undefined;
  return result;
}

async function updateDesktop(): Promise<void> {
  if (updating || connecting || !window || window.isDestroyed()) return;
  updating = true;
  updateAbort = new AbortController();
  const controller = updateAbort;
  const item = Menu.getApplicationMenu()?.getMenuItemById("desktop-update");
  if (item) item.enabled = false;
  try {
    const selected = await checkForUpdate(
      process.env.COLINK_UPDATE_MANIFEST_URL,
      app.getVersion(),
      process.platform,
      process.arch,
      net.fetch as typeof fetch,
    );
    if (quitting || controller.signal.aborted) return;
    if (!selected) {
      await dialog.showMessageBox(window, {
        type: "info",
        title: copy().updateTitle,
        message: copy().updateCurrent,
      });
      return;
    }
    const reconnect = sidecar ? null : server;
    const outcome = await installUpdate(selected, {
      confirm: async (release) => {
        const strings = copy();
        const result = await dialog.showMessageBox(window!, {
          type: "question",
          title: strings.updateTitle,
          message: strings.updateConfirm.replace("{version}", release.version),
          buttons: [strings.cancel, strings.updateInstall],
          defaultId: 0,
          cancelId: 0,
        });
        return result.response === 1 && !quitting && !controller.signal.aborted;
      },
      download: (release) =>
        downloadInstaller(
          release,
          app.getPath("temp"),
          net.fetch as typeof fetch,
          {
            signal: controller.signal,
            onProgress: (received, total) => {
              if (window && !window.isDestroyed())
                window.setProgressBar(total > 0 ? received / total : 2);
            },
          },
        ),
      stop: async () => {
        if (quitting || controller.signal.aborted)
          throw new Error("UPDATE_STOP_FAILED");
        await showSetup(copy().updateInstalling);
        return (await stopSidecar()).stopped;
      },
      handOff: (kind, path) =>
        handOffInstaller(kind, path, process.platform, {
          openPath: shell.openPath,
          launch: launchDetachedInstaller,
        }),
      restore: async () => {
        if (quitting) return;
        if (reconnect === undefined) await showSetup();
        else {
          await connect(reconnect, false);
          if (!server) throw new Error("UPDATE_RECOVERY_FAILED");
        }
      },
    });
    if (outcome === "opened") app.quit();
  } catch (error) {
    if (!quitting && window && !window.isDestroyed())
      await dialog.showMessageBox(window, {
        type: "error",
        title: copy().updateTitle,
        message: desktopUpdateMessage(
          error instanceof Error ? error.message : "",
          app.getLocale(),
        ),
      });
  } finally {
    updating = false;
    updateAbort = undefined;
    if (item) item.enabled = true;
    if (window && !window.isDestroyed()) window.setProgressBar(-1);
  }
}

async function connect(value: string | null, persist: boolean): Promise<void> {
  if (connecting) throw new Error("CONNECTING");
  connecting = true;
  clearLocalAccess();
  try {
    await stopSidecar();
    let target: string;
    if (value !== null) {
      if (typeof value !== "string" || value.length > 2048)
        throw new Error("INVALID_SERVER_URL");
      target = normalizeServerURL(value);
      const response = await net.fetch(new URL("api/health", target).href, {
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      const body = (await response.json()) as { ok?: boolean };
      if (!response.ok || body.ok !== true)
        throw new Error("SERVER_UNAVAILABLE");
    } else {
      const portable = portableRoot();
      const launch = await portableLaunch(portable);
      const port = await reserveRandomPort();
      await ensureWizardPassword(paths.server);
      sidecar = new SidecarSupervisor(
        {
          ...launch,
          port,
          env: buildSidecarEnv(process.env, {
            server: paths.server,
            portable,
            port,
          }),
        },
        () => {
          clearLocalAccess();
          if (!quitting && !connecting)
            void stopSidecar()
              .then(() => showSetup(copy().failed))
              .catch(() => showSetup(copy().quitFailed));
        },
      );
      sidecar.start();
      await sidecar.waitUntilReady();
      target = `http://127.0.0.1:${port}/`;
    }
    if (quitting) {
      await stopSidecar();
      return;
    }
    if (persist) {
      await saveConnection(paths.root, value === null ? null : target);
      savedServer = value === null ? null : target;
    }
    server = target;
    await window!.loadURL(target);
  } catch (error) {
    await stopSidecar();
    await showSetup(
      error instanceof Error && error.message === "BUNDLED_RUNTIME_MISSING"
        ? copy().localMissing
        : copy().failed,
    );
  } finally {
    connecting = false;
  }
}

function registerIPC(): void {
  ipcMain.handle(CHANNELS.setup, (event) => {
    sender(event, true);
    return { copy: copy(), server: savedServer ?? "", error: setupError };
  });
  ipcMain.handle(CHANNELS.connect, async (event, value: string | null) => {
    sender(event, true);
    if (updating) throw new Error("UPDATE_IN_PROGRESS");
    await connect(value, true);
  });
  ipcMain.handle(CHANNELS.select, async (event, request: ScopeSelection) => {
    sender(event);
    return local.select(request, async () => {
      const strings = desktopLocale(request.locale);
      const result = await dialog.showOpenDialog(window!, {
        title:
          request.kind === "directory"
            ? strings.selectDirectory
            : strings.selectFiles,
        buttonLabel: strings.select,
        message: strings.localNotice,
        properties:
          request.kind === "directory"
            ? ["openDirectory", "dontAddToRecent"]
            : ["openFile", "multiSelections", "dontAddToRecent"],
        filters:
          request.kind === "files"
            ? [
                {
                  name: strings.files,
                  extensions: localFileExtensions,
                },
              ]
            : [],
      });
      return result.canceled ? [] : result.filePaths;
    });
  });
  ipcMain.handle(CHANNELS.consume, (event, request: ScopeConsumption) => {
    sender(event);
    return local.consume(request);
  });
  ipcMain.handle(CHANNELS.materialEndpoint, (event, agentId: string) => {
    sender(event);
    if (connecting || quitting) throw new Error("LOCAL_SCOPE_REVOKED");
    if (
      typeof agentId !== "string" ||
      !agentId ||
      agentId === "." ||
      agentId === ".." ||
      agentId.length > 8192
    )
      throw new Error("LOCAL_SCOPE_INVALID");
    return new URL(
      `api/agents/${encodeURIComponent(agentId)}/chat/local-material`,
      server!,
    ).href;
  });
  for (const { format, channel, title, name } of [
    {
      format: "docx",
      channel: CHANNELS.createDocx,
      title: "saveDocx",
      name: "docxName",
    },
    {
      format: "xlsx",
      channel: CHANNELS.createXlsx,
      title: "saveXlsx",
      name: "xlsxName",
    },
    {
      format: "pptx",
      channel: CHANNELS.createPptx,
      title: "savePptx",
      name: "pptxName",
    },
    {
      format: "pdf",
      channel: CHANNELS.createPdf,
      title: "savePdf",
      name: "pdfName",
    },
  ] as const) {
    ipcMain.handle(channel, (event, request: DocumentCreation) => {
      sender(event);
      const target = server!;
      const portable = portableRoot();
      let runtime: Awaited<ReturnType<typeof documentRuntime>> | undefined;
      const getRuntime = async () =>
        (runtime ??= await documentRuntime(portable, format));
      const artifact = local.createArtifact(
        request,
        async () => {
          const strings = desktopLocale(request.locale);
          const result = await dialog.showSaveDialog(window!, {
            title: strings[title],
            defaultPath: strings[name],
            filters: [{ name: format.toUpperCase(), extensions: [format] }],
            properties: ["dontAddToRecent"],
          });
          return result.canceled ? undefined : result.filePath;
        },
        async (source, signal) => {
          const launch = await getRuntime();
          const text = await requestDocumentText(
            target,
            request,
            format,
            source,
            signal,
            net.fetch as typeof fetch,
          );
          return documentCodec(
            launch,
            "write",
            Buffer.from(text, "utf8"),
            signal,
          );
        },
        (...args) => publishDocument(runtime!, ...args),
        async (bytes, signal, sourceFormat) =>
          (
            await documentCodec(
              await getRuntime(),
              "read",
              bytes,
              signal,
              sourceFormat,
            )
          ).toString("utf8"),
        format,
      );
      return artifact.catch((error: unknown) => {
        // Electron logs rejected IPC handlers in the main process.
        if (error instanceof InvalidPptxCsv)
          return { invalidCsv: error.fileName };
        throw error;
      });
    });
  }
  ipcMain.handle(CHANNELS.recognizePdf, (event, request: ScopeConsumption) => {
    sender(event);
    return recognizePdf(local, portableRoot(), request, async () => {
      const strings = desktopLocale(request.locale);
      const extension = artifactExtension("ocr");
      const result = await dialog.showSaveDialog(window!, {
        title: strings.saveOcr,
        defaultPath: strings.ocrName,
        filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
        properties: ["dontAddToRecent"],
      });
      return result.canceled ? undefined : result.filePath;
    });
  });
  ipcMain.handle(
    CHANNELS.openDocx,
    (event, request: ScopeSession & { id: string }) => {
      sender(event);
      return local.openArtifact(request, shell.openPath);
    },
  );
  ipcMain.handle(CHANNELS.remove, (event, id: string) => {
    sender(event);
    local.remove(id);
  });
  ipcMain.handle(CHANNELS.browserOpen, (event, request: ScopeSession) => {
    sender(event);
    return browser.open(request);
  });
  ipcMain.handle(CHANNELS.browserList, (event, request: ScopeSession) => {
    sender(event);
    return browser.list(request);
  });
  ipcMain.handle(
    CHANNELS.browserActivate,
    (event, request: LocalBrowserRead, foreground?: boolean) => {
      sender(event);
      return browser.activate(request, foreground !== false);
    },
  );
  ipcMain.handle(CHANNELS.browserRead, (event, request: LocalBrowserRead) => {
    sender(event);
    return browser.read(request, async (page) => {
      const strings = desktopLocale(
        typeof request.locale === "string" ? request.locale : undefined,
      );
      const result = await dialog.showMessageBox(window!, {
        type: "question",
        title: strings.browserReadTitle,
        message: strings.browserReadNotice,
        detail: page.url,
        buttons: [strings.cancel, strings.browserRead],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      return result.response === 1;
    });
  });
  ipcMain.handle(CHANNELS.browserForms, (event, request: LocalBrowserRead) => {
    sender(event);
    return browser.forms(request);
  });
  ipcMain.handle(
    CHANNELS.browserAcknowledgeForm,
    (event, request: BrowserFormAcknowledgment) => {
      sender(event);
      return browser.acknowledgeForm(request);
    },
  );
  ipcMain.handle(
    CHANNELS.browserPendingForm,
    (event, request: LocalBrowserRead) => {
      sender(event);
      return browser.pendingForm(request);
    },
  );
  ipcMain.handle(
    CHANNELS.browserSuggestForm,
    (event, request: BrowserFormSuggestion) => {
      sender(event);
      const endpoint = new URL(
        `api/agents/${encodeURIComponent(
          request.agentId,
        )}/chat/local-browser-form`,
        server!,
      );
      return browser.suggestForm(request, async (instruction, fields) => {
        try {
          const response = await net.fetch(endpoint.toString(), {
            method: "POST",
            headers: {
              Authorization: `Bearer ${request.accessToken}`,
              "Content-Type": "application/json",
              "Accept-Language": request.locale === "zh" ? "zh" : "en",
            },
            body: JSON.stringify({
              instruction,
              fields,
              thread_id: request.conversationId.startsWith("draft:")
                ? null
                : request.conversationId,
            }),
            redirect: "error",
            signal: AbortSignal.timeout(135_000),
          });
          if (!response.ok) throw new Error();
          return (await response.json()).values as unknown;
        } catch {
          throw new Error("BROWSER_FORM_SUGGEST_FAILED");
        }
      });
    },
  );
  ipcMain.handle(
    CHANNELS.browserSubmitForm,
    (event, request: BrowserFormSubmission) => {
      sender(event);
      return browser.submitForm(
        request,
        async ({ form, destination, changes }, page) => {
          const strings = desktopLocale(
            typeof request.locale === "string" ? request.locale : undefined,
          );
          const value = (item: string | boolean) =>
            typeof item === "string"
              ? JSON.stringify(item)
              : item
              ? strings.browserChecked
              : strings.browserUnchecked;
          const result = await dialog.showMessageBox(window!, {
            type: "question",
            title: strings.browserSubmitTitle,
            message: strings.browserSubmitNotice,
            detail: [
              page.url,
              form,
              destination.label,
              `${destination.method.toUpperCase()} ${destination.action_url}`,
              `${strings.browserTarget} ${destination.target}`,
              "",
              ...changes.map(
                ({ label, before, after }) =>
                  `${JSON.stringify(label)}: ${value(before)} → ${value(
                    after,
                  )}`,
              ),
            ].join("\n"),
            buttons: [strings.cancel, strings.browserSubmit],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          });
          return result.response === 1;
        },
      );
    },
  );
  ipcMain.handle(CHANNELS.clear, (event, mode?: "scopes") => {
    sender(event);
    clearLocalAccess(mode === "scopes");
  });
}

function createWindow(): void {
  window = new BrowserWindow({
    title: "Colink",
    icon: appIcon,
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 600,
    show: false,
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
    },
  });
  window.once("ready-to-show", () => window?.show());
  window.on("close", () => clearLocalAccess());
  window.on("closed", () => {
    window = undefined;
    app.quit();
  });
  const contents = window.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", (event) => event.preventDefault());
  const allowed = (url: string): boolean =>
    url === setupPage || Boolean(server && trustedPage(url, server));
  contents.on("will-navigate", (event, url) => {
    clearLocalAccess();
    if (!allowed(url)) event.preventDefault();
  });
  contents.on("will-redirect", (event, url) => {
    clearLocalAccess();
    if (!allowed(url)) event.preventDefault();
  });
  contents.on("will-frame-navigate", (event) => {
    if (!event.isMainFrame || !allowed(event.url)) event.preventDefault();
  });
  contents.on("did-start-navigation", (event) => {
    if (!event.isMainFrame) return;
    clearLocalAccess(event.isSameDocument);
  });
  contents.on("render-process-gone", () => clearLocalAccess());
  contents.session.setPermissionRequestHandler(
    (_contents, _permission, callback) => callback(false),
  );
  contents.session.setPermissionCheckHandler(() => false);
  const strings = copy();
  const menu: MenuItemConstructorOptions[] = [
    ...(process.platform === "darwin" ? [{ role: "appMenu" as const }] : []),
    {
      label: strings.fileMenu,
      submenu: [
        {
          label: strings.serverMenu,
          click: () => {
            if (updating) return;
            void stopSidecar()
              .then(() => showSetup())
              .catch(() => showSetup(copy().failed));
          },
        },
        {
          id: "desktop-update",
          label: strings.updateMenu,
          click: () => {
            void updateDesktop();
          },
        },
        { type: "separator" },
        { role: "quit", label: strings.quit },
      ],
    },
    {
      label: strings.editMenu,
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: strings.viewMenu,
      submenu: [
        { role: "reload" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { role: "togglefullscreen" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(menu));
}

async function start(): Promise<void> {
  // Chromium fixes cache access when ready fires; these paths must be set in the first tick.
  paths = createDataPaths(process.env);
  app.setPath("userData", paths.profile);
  app.setPath("sessionData", paths.profile);
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on("second-instance", () => {
    window?.show();
    window?.focus();
  });
  await app.whenReady();
  if (process.platform === "darwin" && !app.isPackaged) {
    app.dock?.setIcon(appIcon);
  }
  createWindow();
  registerIPC();
  await showSetup();
  try {
    savedServer = (await readConnection(paths.root)) ?? null;
  } catch {
    await showSetup(copy().failed);
    return;
  }
  const configured = process.env.COLINK_SERVER_URL;
  await connect(configured || savedServer, false);
}

app.on("before-quit", (event) => {
  clearLocalAccess();
  updateAbort?.abort();
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  void Promise.allSettled([stopSidecar(), browser.shutdown()])
    .then(([sidecarResult, browserResult]) => {
      if (browserResult.status === "rejected")
        dialog.showErrorBox("Colink", copy().browserCleanupFailed);
      if (sidecarResult.status === "rejected")
        dialog.showErrorBox("Colink", copy().quitFailed);
    })
    .finally(() => app.quit());
});
void start().catch(async () => {
  await app.whenReady();
  dialog.showErrorBox("Colink", copy().failed);
  app.quit();
});
