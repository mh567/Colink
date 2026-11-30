import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { DocxCreation } from "../shared/bridge.js";
import type { DocxOutput, DocxPublisher } from "./local-files.js";
import { portableLaunch } from "./sidecar.js";

const MAX_BYTES = 1024 * 1024;

export async function docxRuntime(portable: string) {
  try {
    const launch = await portableLaunch(portable);
    const runner = join(launch.cwd, "docx", "runner.py");
    if ((await realpath(runner)) !== runner || !(await lstat(runner)).isFile())
      throw new Error("invalid-runner");
    return { ...launch, runner };
  } catch {
    throw new Error("LOCAL_DOCX_RUNTIME_MISSING");
  }
}

type Runtime = Awaited<ReturnType<typeof docxRuntime>>;

export async function docxCodec(
  launch: Runtime,
  mode: "read" | "write",
  input: Buffer,
  signal: AbortSignal,
): Promise<Buffer> {
  const errorCode =
    mode === "read"
      ? "LOCAL_DOCX_INVALID_FILE"
      : "LOCAL_DOCX_GENERATION_FAILED";
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    const child = spawn(launch.executable, ["-I", "-B", launch.runner, mode], {
      cwd: launch.cwd,
      signal: deadline,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let length = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > MAX_BYTES) child.kill();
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
      if (
        failed ||
        deadline.aborted ||
        code !== 0 ||
        !length ||
        length > MAX_BYTES
      )
        reject(new Error(errorCode));
      else resolve(Buffer.concat(chunks, length));
    });
    child.stdin.end(input);
  });
}

export function publishDocx(
  runtime: Runtime,
  output: DocxOutput,
  document: Buffer,
  signal: AbortSignal,
  authorize: (commit: () => void) => Promise<void>,
): ReturnType<DocxPublisher> {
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
      ["-I", "-B", runtime.runner, "publish"],
      {
        cwd: runtime.cwd,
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
        reject(new Error("LOCAL_DOCX_SAVE_FAILED"));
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
        reject(new Error("LOCAL_DOCX_SAVE_FAILED"));
      }
    });
    child.stdin.write(Buffer.concat([Buffer.from(`${metadata}\n`), document]));
  });
}

export async function requestDocxText(
  server: string,
  request: DocxCreation,
  text: string,
  signal: AbortSignal,
  fetcher: typeof fetch,
): Promise<string> {
  try {
    const response = await fetcher(
      new URL(
        `api/agents/${encodeURIComponent(request.agentId)}/chat/local-docx`,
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
  throw new Error("LOCAL_DOCX_GENERATION_FAILED");
}
