import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import type {
  DocumentCreation,
  DocumentFormat,
  ScopeConsumption,
} from "../shared/bridge.js";
import {
  MAX_PDF_BYTES,
  type ArtifactOutput,
  type ArtifactPublisher,
  type LocalFiles,
} from "./local-files.js";
import { portableLaunch } from "./sidecar.js";

const MAX_BYTES = 1024 * 1024;

function documentEnvironment(
  format: DocumentFormat,
): NodeJS.ProcessEnv | undefined {
  if (format !== "ocr") return undefined;
  const env: NodeJS.ProcessEnv = { PYTHONUTF8: "1" };
  if (process.platform === "win32" && process.env.SystemRoot)
    env.SystemRoot = process.env.SystemRoot;
  return env;
}

export async function documentRuntime(
  portable: string,
  format: DocumentFormat,
) {
  try {
    const launch = await portableLaunch(portable);
    const checkedRunner = async (name: string) => {
      const runner = join(launch.cwd, name, "runner.py");
      if (
        (await realpath(runner)) !== runner ||
        !(await lstat(runner)).isFile()
      )
        throw new Error("invalid-runner");
      return runner;
    };
    const publisher = await checkedRunner("docx");
    const runner =
      format === "pptx" || format === "pdf" || format === "ocr"
        ? await checkedRunner(format)
        : publisher;
    return { ...launch, publisher, runner, format };
  } catch {
    throw new Error(`LOCAL_${format.toUpperCase()}_RUNTIME_MISSING`);
  }
}

type Runtime = Awaited<ReturnType<typeof documentRuntime>>;

export async function documentCodec(
  launch: Runtime,
  mode: "read" | "write",
  input: Buffer,
  signal: AbortSignal,
  format = launch.format,
): Promise<Buffer> {
  const prefix = `LOCAL_${format.toUpperCase()}`;
  const errorCode =
    format === "ocr"
      ? "LOCAL_OCR_RECOGNITION_FAILED"
      : mode === "read"
        ? `${prefix}_INVALID_FILE`
        : `${prefix}_GENERATION_FAILED`;
  const command =
    format === "xlsx"
      ? `xlsx-${mode}`
      : (format === "pptx" || format === "pdf") && mode === "write"
        ? "create"
        : mode;
  const runner = format === "docx" ? launch.publisher : launch.runner;
  const maxOutput =
    format === "pdf" && mode === "write"
      ? Math.ceil(MAX_PDF_BYTES / 3) * 4 + 1024
      : MAX_BYTES;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timeout = AbortSignal.timeout(format === "ocr" ? 120_000 : 20_000);
    const deadline = AbortSignal.any([signal, timeout]);
    const args = format === "ocr" ? [] : [command];
    const child = spawn(launch.executable, ["-I", "-B", runner, ...args], {
      cwd: launch.cwd,
      env: documentEnvironment(format),
      signal: deadline,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let length = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > maxOutput) child.kill();
      else chunks.push(chunk);
    });
    let failed = false;
    child.on("error", () => {
      failed = true;
    });
    child.stdin.on("error", () => {
      failed = true;
    });
    child.on("close", (code) => {
      if (format === "ocr" && timeout.aborted && !signal.aborted) {
        reject(new Error("LOCAL_OCR_TIMEOUT"));
        return;
      }
      if (failed || deadline.aborted || !length || length > maxOutput) {
        reject(new Error(errorCode));
        return;
      }
      const output = Buffer.concat(chunks, length);
      if (format === "pptx" || format === "pdf" || format === "ocr") {
        try {
          resolve(jsonCodecResult(output, mode, format, code, errorCode));
        } catch (error) {
          reject(error);
        }
      } else if (code === 0) resolve(output);
      else reject(new Error(errorCode));
    });
    child.stdin.end(input);
  });
}

function jsonCodecResult(
  output: Buffer,
  mode: "read" | "write",
  format: "pptx" | "pdf" | "ocr",
  code: number | null,
  errorCode: string,
): Buffer {
  let result: { text?: string; deck?: string; document?: string; error?: string };
  try {
    result = JSON.parse(output.toString("utf8"));
  } catch {
    throw new Error(errorCode);
  }
  if (format === "ocr") {
    switch (result?.error) {
      case "OCR_INVALID_PDF":
      case "OCR_PARSE_FAILED":
        throw new Error("LOCAL_OCR_INVALID_FILE");
      case "OCR_ENCRYPTED_PDF":
        throw new Error("LOCAL_OCR_ENCRYPTED_FILE");
      case "OCR_MODELS_MISSING":
      case "OCR_DEPS_MISSING":
        throw new Error("LOCAL_OCR_RUNTIME_MISSING");
      case "OCR_FILE_LIMIT":
      case "OCR_PAGE_LIMIT":
      case "OCR_PAGE_SIZE":
      case "OCR_TEXT_LIMIT":
        throw new Error("LOCAL_OCR_SOURCE_LIMIT");
      case "OCR_PAGE_EMPTY":
        throw new Error("LOCAL_OCR_NO_TEXT");
    }
  }
  if (result?.error === "PPTX_RUNTIME_UNAVAILABLE")
    throw new Error("LOCAL_PPTX_RUNTIME_MISSING");
  if (result?.error === "PPTX_UNSUPPORTED_CHART")
    throw new Error("LOCAL_PPTX_UNSUPPORTED_CHART");
  if (result?.error === "PPTX_INVALID_REPORT")
    throw new Error("LOCAL_PPTX_INVALID_REPORT");
  if (result?.error === "PPTX_SOURCE_LIMIT")
    throw new Error("LOCAL_SCOPE_LIMIT");
  if (
    result?.error === "PDF_RUNTIME_UNAVAILABLE" ||
    result?.error === "PDF_FONT_MISSING"
  )
    throw new Error("LOCAL_PDF_RUNTIME_MISSING");
  if (result?.error === "PDF_UNSUPPORTED_GLYPH")
    throw new Error("LOCAL_PDF_UNSUPPORTED_GLYPH");
  if (mode === "read" && format === "pdf" && result?.error?.endsWith("_LIMIT"))
    throw new Error("LOCAL_PDF_SOURCE_LIMIT");
  const document = format === "pdf" ? result?.document : result?.deck;
  const value = mode === "read" ? result?.text : document;
  if (code !== 0 || typeof value !== "string" || !value.trim())
    throw new Error(errorCode);
  const bytes = Buffer.from(value, mode === "read" ? "utf8" : "base64");
  if (format === "pdf" && mode === "write" && bytes.length > MAX_PDF_BYTES)
    throw new Error(errorCode);
  return bytes;
}

export function publishDocument(
  runtime: Runtime,
  output: ArtifactOutput,
  document: Buffer,
  signal: AbortSignal,
  authorize: (commit: () => void) => Promise<void>,
): ReturnType<ArtifactPublisher> {
  const command =
    runtime.format === "docx" ? "publish" : `publish-${runtime.format}`;
  const errorCode = `LOCAL_${runtime.format.toUpperCase()}_SAVE_FAILED`;
  const metadata = JSON.stringify({
    path: output.path,
    dev: String(output.parent.dev),
    ino: String(output.parent.ino),
    size: document.length,
  });
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(
      runtime.executable,
      ["-I", "-B", runtime.publisher, command],
      {
        cwd: runtime.cwd,
        env: documentEnvironment(runtime.format),
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    const cancel = () => {
      if (!child.stdin.writableEnded) child.stdin.end();
    };
    signal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => child.kill(), 10_000);
    let response = "";
    let ready = false;
    let failed = false;
    let authorizationFailure: unknown;
    child.on("error", () => {
      failed = true;
    });
    child.stdin.on("error", () => {
      failed = true;
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (failed) return;
      response += chunk;
      if (response.length > 4096) {
        failed = true;
        cancel();
        return;
      }
      if (!ready && response.startsWith("ready\n")) {
        ready = true;
        response = response.slice("ready\n".length);
        clearTimeout(timer);
        if (!signal.aborted) {
          void authorize(() => child.stdin.end("1")).catch((error: unknown) => {
            authorizationFailure = error;
            cancel();
          });
        }
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      if (authorizationFailure) {
        reject(authorizationFailure);
        return;
      }
      if (failed || code !== 0) {
        reject(new Error(errorCode));
        return;
      }
      try {
        const result = JSON.parse(response) as {
          dev?: string;
          ino?: string;
          cancelled?: true;
          error?: string;
        };
        if (result.error) reject(new Error(result.error));
        else if (result.cancelled) resolve(null);
        else resolve({ dev: BigInt(result.dev!), ino: BigInt(result.ino!) });
      } catch {
        reject(new Error(errorCode));
      }
    });
    child.stdin.write(Buffer.concat([Buffer.from(`${metadata}\n`), document]));
  });
}

export async function requestDocumentText(
  server: string,
  request: DocumentCreation,
  format: Exclude<DocumentFormat, "ocr">,
  text: string,
  signal: AbortSignal,
  fetcher: typeof fetch,
): Promise<string> {
  try {
    const response = await fetcher(
      new URL(
        `api/agents/${encodeURIComponent(
          request.agentId,
        )}/chat/local-${format}`,
        server,
      ),
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${request.accessToken}`,
          "Content-Type": "application/json",
          "Accept-Language": request.locale ?? "en",
        },
        body: JSON.stringify({
          thread_id: request.conversationId.startsWith("draft:")
            ? null
            : request.conversationId,
          instruction: request.instruction,
          text,
        }),
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(135_000)]),
      },
    );
    if ([401, 403, 404].includes(response.status))
      throw new Error("LOCAL_SCOPE_AUTH_FAILED");
    if (response.ok) {
      const data = (await response.json()) as { text?: unknown };
      if (
        typeof data.text === "string" &&
        data.text.trim() &&
        data.text.length <= 60_000
      )
        return data.text;
    }
  } catch (error) {
    if (error instanceof Error && error.message === "LOCAL_SCOPE_AUTH_FAILED")
      throw error;
  }
  throw new Error(`LOCAL_${format.toUpperCase()}_GENERATION_FAILED`);
}

export function recognizePdf(
  local: LocalFiles,
  portable: string,
  request: ScopeConsumption,
  pick: () => Promise<string | undefined>,
) {
  let runtime: Promise<Runtime> | undefined;
  const getRuntime = () => (runtime ??= documentRuntime(portable, "ocr"));
  return local.createArtifact(
    request,
    async (signal) => {
      await getRuntime();
      signal.throwIfAborted();
      return pick();
    },
    async (text) => Buffer.from(`${text}\n`, "utf8"),
    async (...args) => publishDocument(await getRuntime(), ...args),
    async (bytes, signal) =>
      (await documentCodec(await getRuntime(), "read", bytes, signal)).toString("utf8"),
    "ocr",
  );
}
