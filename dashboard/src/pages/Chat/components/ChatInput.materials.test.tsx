import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { App } from "antd";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { initReactI18next } from "react-i18next";
import type { ComponentProps } from "react";
import i18n from "../../../i18n";
import en from "../../../locales/en.json";
import {
  applyRenewedAccessToken,
  clearAuthToken,
  getAuthToken,
  request,
  setAuthToken,
} from "../../../api/request";
import ChatInput from "./ChatInput";
import ChatPage from "..";
import type { OctopAgent } from "../../../context/AgentContext";

vi.unmock("react-i18next");
vi.mock("../../../components/PdfDocumentPreview", () => ({
  default: () => null,
  PdfViewerSkeleton: () => null,
}));

const testAgents = vi.hoisted(() => [] as OctopAgent[]);

const agent = {
  id: 1,
  agent_id: "agent-1",
  name: "Local expert",
  description: null,
  persona_mbti: null,
  default_model: null,
  system_prompt: null,
  template_name: null,
  state: "failed",
  last_error: "octop:agent_errors.no_models_configured",
  icon: null,
  icon_name: null,
  icon_url: null,
  color: null,
  config: {},
} satisfies OctopAgent;

vi.mock("../../../context/AgentContext", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../../../context/AgentContext")
  >();
  const value = {
    activeAgentId: "agent-1",
    get activeAgent() {
      return testAgents[0] ?? null;
    },
    agents: testAgents,
    loading: false,
    error: null,
    setActiveAgent: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
  };
  return { ...actual, useAgent: () => value };
});

const scope = {
  id: "scope-1",
  name: "minutes.txt",
  path: "/selected/minutes.txt",
  kind: "file" as const,
};
const native = {
  select: vi.fn(),
  remove: vi.fn(),
  clear: vi.fn(),
  consume: vi.fn(),
  createDocx: vi.fn(),
  openDocx: vi.fn(),
  materialEndpoint: vi.fn(),
};
const upload = vi.fn();
const localQuestion = vi.fn();

function composer(props: Partial<ComponentProps<typeof ChatInput>> = {}) {
  return (
    <MemoryRouter>
      <App>
        <ChatInput
          agentId="agent-1"
          threadId="thread-1"
          onSend={vi.fn()}
          onCancel={vi.fn()}
          onNewChat={vi.fn()}
          isStreaming={false}
          {...props}
        />
      </App>
    </MemoryRouter>
  );
}

async function selectLocalFile(path = scope.path) {
  fireEvent.click(screen.getByRole("button", { name: "Use on this computer" }));
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Select local files" }),
  );
  await screen.findByText(path);
}

function pasteAttachment(
  file = new File(["agenda"], "agenda.txt", { type: "text/plain" }),
) {
  fireEvent.paste(screen.getByRole("textbox"), {
    clipboardData: {
      items: [
        {
          kind: "file",
          getAsFile: () => file,
        },
      ],
    },
  });
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    resources: { en: { translation: en } },
    lng: "en",
    fallbackLng: "en",
    interpolation: { escapeValue: false },
  });
});

beforeEach(() => {
  vi.stubGlobal("BASE_URL", "");
  const getComputedStyle = window.getComputedStyle;
  vi.spyOn(window, "getComputedStyle").mockImplementation((element) =>
    getComputedStyle(element),
  );
  sessionStorage.clear();
  setAuthToken("session-token");
  vi.clearAllMocks();
  native.select.mockResolvedValue([scope]);
  native.remove.mockResolvedValue(undefined);
  native.clear.mockResolvedValue(undefined);
  native.consume.mockResolvedValue({
    text: "Delivery is due on Monday.",
    sources: [{ name: scope.name, path: scope.path }],
  });
  native.createDocx.mockResolvedValue({ id: "docx-1", name: "会议汇总.docx" });
  native.openDocx.mockResolvedValue(undefined);
  native.materialEndpoint.mockResolvedValue(
    "https://colink.example.test/office/api/agents/agent-1/chat/local-material",
  );
  localQuestion.mockResolvedValue(Response.json({ text: "Private reply" }));
  window.colinkDesktop = { localFiles: native };
  upload.mockResolvedValue(
    Response.json({
      path: "inbound/agenda.txt",
      workspace_path: "inbound/agenda.txt",
      filename: "agenda.txt",
      media_type: "text/plain",
      url: "",
      access_url: "/files/agenda.txt",
    }),
  );
  vi.stubGlobal(
    "XMLHttpRequest",
    class {
      onload?: () => void;
      status = 200;
      responseText = "";
      method = "";
      url = "";
      open(method: string, url: string) {
        this.method = method;
        this.url = url;
      }
      setRequestHeader() {}
      getResponseHeader() {
        return null;
      }
      send(body: FormData) {
        void upload(this.url, { method: this.method, body }).then(
          async (response: Response) => {
            this.status = response.status;
            this.responseText = await response.text();
            this.onload?.();
          },
        );
      }
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (
        url.endsWith("/api/plugins") ||
        url.endsWith("/api/connector-instances")
      )
        return Response.json([]);
      if (url.endsWith("/chat/local-material") && init?.method === "POST")
        return localQuestion(JSON.parse(String(init.body)), init, url);
      if (url.endsWith("/upload") && init?.method === "POST")
        return upload(input, init);
      if (url.includes("/slash/commands"))
        return Response.json({ commands: [] });
      if (url.endsWith("/settings/upload"))
        return Response.json({ max_upload_bytes: 1048576 });
      if (url.endsWith("/voice/active"))
        return Response.json({
          stt: "browser",
          tts: "browser",
          stt_realtime: false,
        });
      throw new Error(`Unexpected request: ${url}`);
    }),
  );
});

it("answers from the explicitly chosen local browser page in the composer", async () => {
  const page = {
    id: "tab-1",
    title: "Inventory",
    url: "https://inventory.example.test/orders",
    selection: 1,
  };
  const browser = {
    open: vi.fn().mockResolvedValue(undefined),
    list: vi.fn().mockResolvedValue([page]),
    activate: vi.fn().mockResolvedValue(undefined),
    read: vi.fn().mockResolvedValue({
      ...page,
      text: "DEMO-42 has 18 units.",
      incomplete: false,
    }),
  };
  Object.assign(window.colinkDesktop!, { localBrowser: browser });
  const onSend = vi.fn();
  render(composer({ onSend }));
  fireEvent.click(screen.getByRole("button", { name: "Use on this computer" }));
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Local web page" }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Open dedicated browser" }),
  );
  await waitFor(() => expect(browser.open).toHaveBeenCalled());
  fireEvent.click(screen.getByRole("button", { name: "Refresh tabs" }));
  fireEvent.click(await screen.findByRole("button", { name: /Inventory/ }));
  await screen.findByRole("region", { name: "Local web page" });
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "How many units are available?" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByText("Private reply")).toBeInTheDocument();
  expect(localQuestion.mock.calls[0]?.[0]).toEqual({
    instruction: "How many units are available?",
    text: "DEMO-42 has 18 units.",
    thread_id: "thread-1",
    attachments: [],
  });
  expect(onSend).not.toHaveBeenCalled();
});

it("shows field changes in the composer and requires checking an uncertain submission", async () => {
  const url = "https://inventory.example.test/orders";
  const page = { id: "tab-1", title: "Inventory", url, selection: 1 };
  const destination = {
    id: "save",
    label: "Save",
    action_url: `${url}/save`,
    method: "post",
    target: "_self",
  };
  const browser = {
    list: vi.fn().mockResolvedValue([page]),
    activate: vi.fn().mockResolvedValue(undefined),
    forms: vi
      .fn()
      .mockResolvedValue([
        { id: "order", label: "Order", submitters: [destination] },
      ]),
    suggestForm: vi.fn().mockResolvedValue({
      id: 2,
      form: "Order",
      destination,
      changes: [{ label: "Quantity", before: "1", after: "4" }],
    }),
    submitForm: vi.fn().mockResolvedValue("outcome_unknown"),
    pendingForm: vi
      .fn()
      .mockResolvedValue({ id: "receipt", destination: `${url}/previous` }),
    acknowledgeForm: vi.fn().mockResolvedValue(undefined),
  };
  Object.assign(window.colinkDesktop!, { localBrowser: browser });
  const onSend = vi.fn();
  render(composer({ onSend, initialText: "Set quantity to 4" }));
  fireEvent.click(screen.getByRole("button", { name: "Use on this computer" }));
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Local web page" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Refresh tabs" }));
  fireEvent.click(await screen.findByRole("button", { name: /Inventory/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Form filling" }));
  const readForms = await screen.findByRole("button", { name: "Read forms" });
  const panel = within(readForms.closest<HTMLElement>("[role=dialog]")!);
  fireEvent.click(readForms);
  await waitFor(() =>
    expect(
      panel.getByRole("button", { name: "Generate field suggestions" }),
    ).toBeEnabled(),
  );
  fireEvent.click(
    panel.getByRole("button", { name: "Generate field suggestions" }),
  );
  expect(await panel.findByText('Quantity: "1" → "4"')).toBeInTheDocument();
  expect(browser.submitForm).not.toHaveBeenCalled();
  fireEvent.click(panel.getByRole("button", { name: "Submit form" }));
  expect(
    await panel.findByText(
      "Check the business page for the previous submission before starting another.",
    ),
  ).toBeInTheDocument();
  expect(
    panel.queryByRole("button", { name: "Submit form" }),
  ).not.toBeInTheDocument();
  expect(browser.submitForm).toHaveBeenCalledTimes(1);
  expect(await panel.findByText(`${url}/previous`)).toBeInTheDocument();
  expect(onSend).not.toHaveBeenCalled();
});

it("blocks a web page question until ordinary attachments are removed", async () => {
  const page = {
    id: "tab-1",
    title: "Inventory",
    url: "https://inventory.example.test/orders",
    selection: 1,
  };
  const browser = {
    list: vi.fn().mockResolvedValue([page]),
    activate: vi.fn().mockResolvedValue(undefined),
    read: vi.fn().mockResolvedValue({ text: "18 units", incomplete: false }),
  };
  Object.assign(window.colinkDesktop!, { localBrowser: browser });
  render(composer({ initialText: "How many units are available?" }));
  pasteAttachment();
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Send attachment" }),
  );
  await screen.findByText("agenda.txt");
  fireEvent.click(screen.getByRole("button", { name: "Use on this computer" }));
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Local web page" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Refresh tabs" }));
  fireEvent.click(await screen.findByRole("button", { name: /Inventory/ }));
  await screen.findByRole("region", { name: "Local web page" });
  expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
  expect(browser.read).not.toHaveBeenCalled();
  expect(localQuestion).not.toHaveBeenCalled();
  const attachment = screen.getByText("agenda.txt");
  const remove =
    attachment.parentElement?.parentElement?.querySelector("button");
  expect(remove).not.toBeNull();
  fireEvent.click(remove!);
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByText("Private reply")).toBeInTheDocument();
  expect(localQuestion.mock.calls[0]?.[0]).toMatchObject({ attachments: [] });
});

it("opens the actual browser tab when choosing between identical labels", async () => {
  const page = {
    id: "tab-1",
    title: "Inventory",
    url: "https://inventory.example.test/orders",
    selection: 1,
  };
  const secondPage = { ...page, id: "tab-2" };
  let finishActivation!: () => void;
  const browser = {
    list: vi.fn().mockResolvedValue([page, secondPage]),
    activate: vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishActivation = resolve;
        }),
    ),
  };
  Object.assign(window.colinkDesktop!, { localBrowser: browser });
  render(composer());
  fireEvent.click(screen.getByRole("button", { name: "Use on this computer" }));
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Local web page" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Refresh tabs" }));
  fireEvent.click(
    await screen.findByRole("button", { name: /Tab 2: Inventory/ }),
  );
  await waitFor(() => expect(browser.activate).toHaveBeenCalledTimes(1));
  const picker = screen.getByRole("dialog");
  expect(within(picker).queryByRole("button", { name: "Close" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Local web page" })).toBeNull();
  await act(async () => finishActivation());
  await screen.findByRole("region", { name: "Local web page" });
  expect(browser.activate).toHaveBeenCalledWith(
    expect.objectContaining({ page: secondPage }),
    true,
  );
});

it("guides an unauthorized employee to verify their account permission", async () => {
  const browser = {
    list: vi.fn().mockRejectedValue(new Error("BROWSER_NOT_AUTHORIZED")),
  };
  Object.assign(window.colinkDesktop!, { localBrowser: browser });
  render(composer());
  fireEvent.click(screen.getByRole("button", { name: "Use on this computer" }));
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Local web page" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Refresh tabs" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    /sign-in and account permissions/i,
  );
});

it("creates and opens a DOCX from the composer without posting a normal chat turn", async () => {
  const onSend = vi.fn();
  render(composer({ onSend }));
  await selectLocalFile();
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Combine the minutes into a report" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Generate DOCX" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Open 会议汇总.docx" }),
  );
  expect(native.createDocx).toHaveBeenCalledWith({
    accessToken: "session-token",
    agentId: "agent-1",
    conversationId: "thread-1",
    locale: "en",
    ids: ["scope-1"],
    instruction: "Combine the minutes into a report",
  });
  expect(native.openDocx).toHaveBeenCalledWith(
    expect.objectContaining({ id: "docx-1" }),
  );
  expect(screen.queryByText(scope.path)).not.toBeInTheDocument();
  expect(onSend).not.toHaveBeenCalled();
});

it("offers scan recognition on the chat page when the expert cannot start without a model", async () => {
  const recognizePdf = vi.fn().mockResolvedValue({
    id: "scan-1",
    name: "Recognized text.txt",
  });
  window.colinkDesktop = {
    localFiles: {
      ...native,
      recognizePdf,
      openArtifact: vi.fn().mockResolvedValue(undefined),
    },
  };
  const path = "/selected/scan.pdf";
  native.select.mockResolvedValueOnce([
    { ...scope, path, name: "scan.pdf", actions: ["pdf", "ocr"] },
  ]);
  testAgents.push(agent);
  try {
    render(
      <MemoryRouter initialEntries={["/chat/agent-1"]}>
        <App>
          <Routes>
            <Route path="/chat/:agentId" element={<ChatPage />} />
          </Routes>
        </App>
      </MemoryRouter>,
    );
    const localPicker = await screen.findByRole("button", {
      name: "Use on this computer",
    });
    expect(localPicker).toBeEnabled();
    expect(screen.getByRole("textbox")).toBeDisabled();
    await selectLocalFile(path);
    fireEvent.click(
      screen.getByRole("button", { name: "Recognize scanned PDF" }),
    );
    expect(
      await screen.findByRole("button", { name: "Open Recognized text.txt" }),
    ).toBeInTheDocument();
  } finally {
    testAgents.pop();
  }
});

it.each([false, true])(
  "recognizes a scan without a chat turn (model unavailable: %s)",
  async (modelUnavailable) => {
    const recognizePdf = vi
      .fn()
      .mockResolvedValue({ id: "scan-1", name: "识别结果.txt" });
    const openArtifact = vi.fn().mockResolvedValue(undefined);
    const onSend = vi.fn();
    const path = "/采购/扫描件.pdf";
    const localFiles = {
      ...native,
      createPdf: vi.fn(),
      recognizePdf,
      openArtifact,
    };
    window.colinkDesktop = { localFiles };
    native.select.mockResolvedValueOnce([
      { ...scope, path, name: "扫描件.pdf", actions: ["pdf", "ocr"] },
    ]);
    render(
      composer({ onSend, disabled: modelUnavailable, allowLocalOcr: true }),
    );
    await selectLocalFile(path);
    const modelHint = screen.queryByText(
      "Generating a text PDF sends only the necessary text to the enterprise model.",
    );
    if (modelUnavailable) expect(modelHint).not.toBeInTheDocument();
    else expect(modelHint).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Recognize scanned PDF" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Open 识别结果.txt" }),
    );
    expect(recognizePdf).toHaveBeenCalledWith({
      accessToken: "session-token",
      agentId: "agent-1",
      conversationId: "thread-1",
      locale: "en",
      ids: ["scope-1"],
    });
    expect(openArtifact).toHaveBeenCalledWith(
      expect.objectContaining({ id: "scan-1" }),
    );
    expect(onSend).not.toHaveBeenCalled();
  },
);

it.each([
  { format: "xlsx", method: "createXlsx" },
  { format: "pptx", method: "createPptx" },
  { format: "pdf", method: "createPdf" },
] as const)(
  "generates and opens a new $format from selected material in the same conversation",
  async ({ format, method }) => {
    const create = vi
      .fn()
      .mockResolvedValue({ id: "saved-1", name: `采购汇总.${format}` });
    const openArtifact = vi.fn().mockResolvedValue(undefined);
    window.colinkDesktop = {
      localFiles: { ...native, [method]: create, openArtifact },
    };
    const path = `/采购/原始资料.${format}`;
    native.select.mockResolvedValueOnce([
      {
        ...scope,
        path,
        name: `原始资料.${format}`,
        actions: [format],
      },
    ]);
    const onSend = vi.fn();
    render(composer({ onSend }));
    await selectLocalFile(path);
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "按货品整理并合计金额" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: `Generate ${format.toUpperCase()}` }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: `Open 采购汇总.${format}` }),
    );
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "thread-1",
        ids: ["scope-1"],
        instruction: "按货品整理并合计金额",
      }),
    );
    expect(openArtifact).toHaveBeenCalledWith(
      expect.objectContaining({ id: "saved-1" }),
    );
    expect(onSend).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  },
);

it.each([
  { pptxEnabled: false, pdfEnabled: false },
  { pptxEnabled: true, pdfEnabled: false },
  { pptxEnabled: false, pdfEnabled: true },
  { pptxEnabled: true, pdfEnabled: true },
])(
  "shows file formats supported by the desktop bridge (PPTX: $pptxEnabled, PDF: $pdfEnabled)",
  async ({ pptxEnabled, pdfEnabled }) => {
    window.colinkDesktop = {
      localFiles: {
        ...native,
        createXlsx: vi.fn(),
        openArtifact: vi.fn(),
        ...(pptxEnabled ? { createPptx: vi.fn() } : {}),
        ...(pdfEnabled ? { createPdf: vi.fn() } : {}),
      },
    };
    render(composer());
    fireEvent.mouseEnter(
      screen.getByRole("button", { name: "Use on this computer" }),
    );
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("DOCX");
    expect(tooltip).toHaveTextContent("XLSX");
    expect(tooltip.textContent?.includes("PPTX")).toBe(pptxEnabled);
    expect(tooltip.textContent?.includes("PDF")).toBe(pdfEnabled);
  },
);

it("shows a PDF parsing error in the conversation", async () => {
  const path = "/采购/损坏资料.pdf";
  window.colinkDesktop = {
    localFiles: {
      ...native,
      createPdf: vi.fn().mockRejectedValue(new Error("LOCAL_PDF_INVALID_FILE")),
      openArtifact: vi.fn(),
    },
  };
  native.select.mockResolvedValueOnce([
    { ...scope, path, name: "损坏资料.pdf", actions: ["pdf"] },
  ]);
  const onSend = vi.fn();
  render(composer({ onSend }));
  await selectLocalFile(path);
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "整理要点" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Generate PDF" }));
  expect(
    await screen.findByText(/Could not read the selected PDF/),
  ).toBeVisible();
  expect(onSend).not.toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();
});

it("names the invalid CSV when the desktop rejects PPTX generation", async () => {
  window.colinkDesktop = {
    localFiles: {
      ...native,
      createPptx: vi
        .fn()
        .mockRejectedValue(new Error("LOCAL_PPTX_INVALID_CSV:验收.csv")),
      openArtifact: vi.fn(),
    },
  };
  const file = { ...scope, name: "验收.csv", path: "/selected/验收.csv" };
  native.select.mockResolvedValueOnce([{ ...file, actions: ["pptx"] }]);
  render(composer({ initialText: "Summarize the report" }));
  await selectLocalFile(file.path);
  fireEvent.click(screen.getByRole("button", { name: "Generate PPTX" }));

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "CSV format is invalid in 验收.csv",
  );
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

it("prompts employees to separate XLSX from document files before proceeding", async () => {
  window.colinkDesktop = {
    localFiles: { ...native, createXlsx: vi.fn(), openArtifact: vi.fn() },
  };
  native.select.mockResolvedValueOnce([
    { ...scope, actions: ["ask", "docx"] },
    {
      ...scope,
      id: "sheet",
      path: "/selected/ledger.xlsx",
      name: "ledger.xlsx",
      actions: ["xlsx"],
    },
  ]);
  render(composer({ initialText: "Summarize" }));
  await selectLocalFile();

  expect(screen.getByRole("alert")).toHaveTextContent(
    "Choose files that support the same action.",
  );
  expect(screen.getByTitle("Send")).toBeDisabled();
  expect(native.consume).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Remove ledger.xlsx" }));
  await waitFor(() => expect(screen.getByTitle("Send")).toBeEnabled());
  expect(screen.getByRole("button", { name: "Generate DOCX" })).toBeEnabled();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

afterEach(() => {
  delete window.colinkDesktop;
  vi.unstubAllGlobals();
  vi.mocked(window.getComputedStyle).mockRestore();
});

describe("chat material choices", () => {
  it("sends a local selection once without requiring an attachment or typed prompt", async () => {
    const onSend = vi.fn();
    render(composer({ onSend }));
    await selectLocalFile();
    expect(screen.getByTitle("Send")).toBeEnabled();
    vi.stubGlobal("BASE_URL", "https://different-api.example.test");
    fireEvent.click(screen.getByTitle("Send"));
    expect(await screen.findByText("Private reply")).toBeInTheDocument();
    expect(localQuestion).toHaveBeenCalledWith(
      {
        instruction: "",
        text: "Delivery is due on Monday.",
        thread_id: "thread-1",
        attachments: [],
      },
      expect.anything(),
      "https://colink.example.test/office/api/agents/agent-1/chat/local-material",
    );
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByText(scope.path)).not.toBeInTheDocument();
    expect(upload).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Continue" },
    });
    fireEvent.click(screen.getByTitle("Send"));
    expect(onSend).toHaveBeenLastCalledWith("Continue", undefined);
    expect(native.consume).toHaveBeenCalledTimes(1);
  });

  it("keeps the draft and never falls back to chat when the intranet request fails", async () => {
    localQuestion.mockResolvedValueOnce(
      Response.json(
        {
          error: {
            code: "LOCAL_MATERIAL_QUERY_FAILED",
            message: "Model unavailable",
          },
        },
        { status: 500 },
      ),
    );
    const onSend = vi.fn();
    render(composer({ onSend, initialText: "Summarize" }));
    await selectLocalFile();
    fireEvent.click(screen.getByTitle("Send"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Model unavailable",
    );
    expect(screen.getByRole("textbox")).toHaveValue("Summarize");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("aborts a pending intranet request when the user cancels", async () => {
    let finish!: (response: Response) => void;
    localQuestion.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    const onSend = vi.fn();
    render(composer({ onSend, initialText: "Summarize" }));
    await selectLocalFile();
    fireEvent.click(screen.getByTitle("Send"));
    await waitFor(() => expect(localQuestion).toHaveBeenCalledOnce());
    const signal = (localQuestion.mock.calls[0][1] as RequestInit).signal;
    fireEvent.click(
      screen.getByRole("button", { name: "Cancel local request" }),
    );
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      finish(Response.json({ text: "Late reply" }));
    });
    expect(screen.queryByText("Late reply")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveValue("Summarize");
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each(["cleared", "replaced", "replaced then renewed"])(
    "does not send a completed local read after the login token is %s",
    async (change) => {
      let finishReading!: (value: { text: string; sources: [] }) => void;
      native.consume.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishReading = resolve;
          }),
      );
      const onSend = vi.fn();
      render(composer({ onSend, initialText: "Summarize" }));
      await selectLocalFile();
      fireEvent.click(screen.getByTitle("Send"));
      if (change === "cleared") clearAuthToken();
      else {
        setAuthToken("another-account");
        if (change === "replaced then renewed")
          applyRenewedAccessToken(
            new Response(null, {
              headers: { "X-Octop-Access-Token": "another-account-renewed" },
            }),
            { Authorization: "Bearer another-account" },
          );
      }
      await act(async () => {
        finishReading({ text: "Private material", sources: [] });
      });
      expect(localQuestion).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
      expect(screen.getByRole("textbox")).toHaveValue("Summarize");
      expect(screen.queryByText(scope.path)).not.toBeInTheDocument();
    },
  );

  it("sends local material when the same login session renews during reading", async () => {
    let finishReading!: (value: { text: string; sources: [] }) => void;
    native.consume.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishReading = resolve;
        }),
    );
    const onSend = vi.fn();
    render(composer({ onSend, initialText: "Summarize" }));
    await selectLocalFile();
    fireEvent.click(screen.getByTitle("Send"));
    for (const token of ["session-renewed", "session-renewed-again"])
      applyRenewedAccessToken(
        new Response(null, {
          headers: { "X-Octop-Access-Token": token },
        }),
        { Authorization: `Bearer ${getAuthToken()}` },
      );
    await act(async () => {
      finishReading({ text: "Private material", sources: [] });
    });
    await screen.findByText("Private reply");
    expect(localQuestion).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Private material" }),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer session-renewed-again",
        }),
      }),
      expect.any(String),
    );
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(screen.queryByText(scope.path)).not.toBeInTheDocument();
  });

  it("keeps local material with the current account when an old account's response arrives", async () => {
    let finishOldRequest!: (response: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOldRequest = resolve;
        }),
    );
    setAuthToken("account-A");
    const oldRequest = request("/auth/me");
    setAuthToken("account-B");
    let finishReading!: (value: { text: string; sources: [] }) => void;
    native.consume.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishReading = resolve;
        }),
    );
    const onSend = vi.fn();
    render(composer({ onSend, initialText: "Summarize" }));
    await selectLocalFile();
    fireEvent.click(screen.getByTitle("Send"));
    expect(native.consume).toHaveBeenCalledWith(
      expect.objectContaining({ accessToken: "account-B" }),
    );
    await act(async () => {
      finishOldRequest(
        Response.json(
          {},
          {
            headers: { "X-Octop-Access-Token": "account-A-renewed" },
          },
        ),
      );
      await oldRequest;
    });
    await act(async () => {
      finishReading({ text: "B private material", sources: [] });
    });
    expect(getAuthToken()).toBe("account-B");
    await screen.findByText("Private reply");
    expect(localQuestion).toHaveBeenCalledWith(
      expect.objectContaining({ text: "B private material" }),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer account-B" }),
      }),
      expect.any(String),
    );
    expect(onSend).not.toHaveBeenCalled();
  });

  it("explains the upload destination before sending and respects cancellation", async () => {
    const onSend = vi.fn();
    render(composer({ onSend, initialText: "Keep this draft" }));
    pasteAttachment();
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText(
        /original files will be uploaded to the enterprise server/,
      ),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        /not be added to a knowledge base or personal memory/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByTitle("Send")).toBeDisabled();
    expect(upload).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.getByTitle("Send")).toBeEnabled());
    expect(upload).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveValue("Keep this draft");
  });

  it("waits for uploading and sends an attachment with one-time local context", async () => {
    let finishUpload!: (response: Response) => void;
    upload.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishUpload = resolve;
        }),
    );
    const onSend = vi.fn();
    render(composer({ onSend, initialText: "Compare these materials" }));
    pasteAttachment();
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Send attachment" }),
    );
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    expect(screen.getByTitle("Send")).toBeDisabled();
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "/status" },
    });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveValue("/status");
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Compare these materials" },
    });
    await act(async () => {
      finishUpload(
        Response.json({
          path: "inbound/agenda.txt",
          workspace_path: "inbound/agenda.txt",
          filename: "agenda.txt",
          media_type: "text/plain",
          url: "",
          access_url: "/files/agenda.txt",
        }),
      );
    });
    expect(
      await screen.findByText("Sent to the enterprise server"),
    ).toBeInTheDocument();
    await selectLocalFile();
    fireEvent.click(screen.getByTitle("Send"));
    await screen.findByText("Private reply");
    expect(onSend).not.toHaveBeenCalled();
    expect(localQuestion).toHaveBeenCalledWith(
      {
        instruction: "Compare these materials",
        text: "Delivery is due on Monday.",
        thread_id: "thread-1",
        attachments: ["inbound/agenda.txt"],
      },
      expect.anything(),
      expect.any(String),
    );
    expect(screen.queryByText(scope.path)).not.toBeInTheDocument();
    expect(
      screen.queryByText("Sent to the enterprise server"),
    ).not.toBeInTheDocument();
  });

  it("keeps the local grant when an uploaded audio attachment cannot be used", async () => {
    upload.mockResolvedValueOnce(
      Response.json({
        workspace_path: "inbound/recording.mp3",
        filename: "recording.mp3",
        media_type: "audio/mpeg",
        access_url: "/files/recording.mp3",
      }),
    );
    const onSend = vi.fn();
    render(composer({ onSend, initialText: "Summarize" }));
    pasteAttachment(
      new File(["audio"], "recording.mp3", { type: "audio/mpeg" }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Send attachment" }),
    );
    await screen.findByText("Sent to the enterprise server");
    await selectLocalFile();
    fireEvent.click(screen.getByTitle("Send"));
    expect(
      await screen.findByText(
        "Remove audio and video attachments before asking about local materials.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(scope.path)).toBeInTheDocument();
    expect(native.consume).not.toHaveBeenCalled();
    expect(localQuestion).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each(["cancel", "switch", "unmount"])(
    "discards pending local context after %s",
    async (reason) => {
      let finishReading!: (value: { text: string; sources: [] }) => void;
      native.consume.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishReading = resolve;
          }),
      );
      const onSend = vi.fn();
      const view = render(composer({ onSend, initialText: "Summarize" }));
      await selectLocalFile();
      fireEvent.click(screen.getByTitle("Send"));
      expect(screen.getByRole("textbox")).toBeDisabled();
      if (reason === "cancel")
        fireEvent.click(
          screen.getByRole("button", { name: "Cancel local request" }),
        );
      else if (reason === "switch")
        view.rerender(composer({ onSend, threadId: "second" }));
      else view.unmount();
      await act(async () => {
        finishReading({ text: "Private material", sources: [] });
      });
      expect(onSend).not.toHaveBeenCalled();
      if (reason === "cancel")
        expect(screen.getByRole("textbox")).toHaveValue("Summarize");
      expect(screen.queryByText(scope.path)).not.toBeInTheDocument();
    },
  );

  it.each([false, true])(
    "does not queue or send local material during a reply (team: %s)",
    async (isTeam) => {
      const onSend = vi.fn();
      const onQueue = vi.fn(() => "ok" as const);
      const view = render(
        composer({ onSend, onQueue, isTeam, initialText: "Summarize" }),
      );
      await selectLocalFile();
      view.rerender(composer({ onSend, onQueue, isTeam, isStreaming: true }));
      fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
      expect(onQueue).not.toHaveBeenCalled();
      await act(async () => undefined);
      expect(onSend).not.toHaveBeenCalled();
      expect(native.consume).not.toHaveBeenCalled();
    },
  );

  it("revokes the local selection when the new-chat slash command is used", async () => {
    const onNewChat = vi.fn();
    render(composer({ onNewChat, initialText: "/new" }));
    await selectLocalFile();
    fireEvent.click(screen.getByTitle("Send"));
    expect(onNewChat).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(scope.path)).not.toBeInTheDocument();
  });

  it("does not carry a local selection past a separate slash-command message", async () => {
    const onSend = vi.fn();
    render(composer({ onSend }));
    await selectLocalFile();
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "/status" },
    });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("/status");
    expect(screen.queryByText(scope.path)).not.toBeInTheDocument();
    expect(native.consume).not.toHaveBeenCalled();
  });
});
