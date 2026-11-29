import { spawn, spawnSync } from "node:child_process";
import type { DocxCreation } from "../shared/bridge.js";
import type { DocxOutput } from "./local-files.js";
import { portableLaunch } from "./sidecar.js";

const CODEC_BOOTSTRAP =
  "import runpy, site; site.addsitedir('packages'); runpy.run_module('octop.infra.utils.docx_pipe', run_name='__main__')";
const MAX_BYTES = 1024 * 1024;

export async function docxRuntime(portable: string) {
  return portableLaunch(portable).catch(() => {
    throw new Error("LOCAL_DOCX_RUNTIME_MISSING");
  });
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
    const child = spawn(
      launch.executable,
      ["-I", "-B", "-c", CODEC_BOOTSTRAP, mode],
      {
        cwd: launch.cwd,
        signal: deadline,
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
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
) {
  const metadata = JSON.stringify({
    path: output.path,
    dev: String(output.parent.dev),
    ino: String(output.parent.ino),
  });
  // Cancel and window changes cannot interleave with the final file commit.
  const child = spawnSync(
    runtime.executable,
    ["-I", "-B", "-c", CODEC_BOOTSTRAP, "publish"],
    {
      cwd: runtime.cwd,
      input: Buffer.concat([Buffer.from(`${metadata}\n`), document]),
      maxBuffer: 4096,
      timeout: 10_000,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  if (child.status !== 0) throw new Error("LOCAL_DOCX_SAVE_FAILED");
  const result = JSON.parse(child.stdout.toString("utf8")) as {
    dev?: string;
    ino?: string;
    error?: string;
  };
  if (result.error) throw new Error(result.error);
  return { dev: BigInt(result.dev!), ino: BigInt(result.ino!) };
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
