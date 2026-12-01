import { randomUUID } from "node:crypto";
import { constants, lstatSync, realpathSync, type Stats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  sep,
} from "node:path";
import {
  artifactExtension,
  type DocumentCreation,
  type DocumentFormat,
  type LocalContext,
  type LocalArtifact,
  type LocalFileAction,
  type LocalScope,
  type ScopeConsumption,
  type ScopeSelection,
  type ScopeSession,
} from "../shared/bridge.js";

type Scope = LocalScope & { device: number; inode: number };
type File = { path: string; scope: Scope; stat: Stats };
type FileIdentity = { dev: bigint; ino: bigint };
export type ArtifactOutput = { path: string; parent: FileIdentity };
export type ArtifactPublisher = (
  output: ArtifactOutput,
  document: Buffer,
  signal: AbortSignal,
  authorize: (commit: () => void) => Promise<void>,
) => Promise<FileIdentity | null>;

export class InvalidPptxCsv extends Error {
  constructor(readonly fileName: string) {
    super("LOCAL_PPTX_INVALID_CSV");
  }
}

function hasValidCsvFields(text: string): boolean {
  const field = /(?:"[^"]*(?:""[^"]*)*"|[^",\r\n]*)(?:,|\r\n?|\n|$)/y;
  while (field.lastIndex < text.length) {
    if (!field.test(text)) return false;
  }
  return true;
}

const MAX_FILES = 20;
const MAX_BYTES = 1024 * 1024;
export const MAX_PDF_BYTES = 20 * MAX_BYTES;
const MAX_CHARACTERS = 60_000;
const LOCAL_FILE_ERROR = /^LOCAL_(SCOPE|DOCX|XLSX|PPTX|PDF|OCR)_[A-Z_]+$/;
const FILE_ACTIONS: Readonly<
  Partial<Record<string, readonly LocalFileAction[]>>
> = {
  ".txt": ["ask", "docx", "pptx"],
  ".md": ["ask", "docx", "pptx"],
  ".csv": ["ask", "docx", "pptx"],
  ".docx": ["docx", "pptx"],
  ".xlsx": ["xlsx"],
  ".pptx": ["pptx"],
  ".pdf": ["pdf", "ocr"],
};

export const localFileExtensions = Object.keys(FILE_ACTIONS).map((ext) =>
  ext.slice(1),
);

function fileActions(path: string): readonly LocalFileAction[] {
  return FILE_ACTIONS[extname(path).toLowerCase()] ?? [];
}

function fail(code: string): never {
  throw new Error(code);
}

function checkSourceSize(size: number, format?: DocumentFormat): void {
  if (format === "pdf" || format === "ocr") {
    if (size > MAX_PDF_BYTES)
      fail(`LOCAL_${format.toUpperCase()}_SOURCE_LIMIT`);
  } else if (size > MAX_BYTES) fail("LOCAL_SCOPE_LIMIT");
}

function validateSession(session: ScopeSession): void {
  if (
    !session ||
    [session.accessToken, session.agentId, session.conversationId].some(
      (v) => typeof v !== "string" || !v || v.length > 8192,
    )
  ) {
    fail("LOCAL_SCOPE_INVALID");
  }
  if (
    session.locale !== undefined &&
    session.locale !== "zh" &&
    session.locale !== "en"
  )
    fail("LOCAL_SCOPE_INVALID");
}

function contains(root: string, path: string): boolean {
  const part = relative(root, path);
  return (
    part === "" ||
    (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
  );
}

function sameFile(
  a: Pick<Stats, "dev" | "ino">,
  b: Pick<Stats, "dev" | "ino">,
): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function outputSelection(path: string, format: DocumentFormat): ArtifactOutput {
  const name = basename(path);
  if (
    !isAbsolute(path) ||
    extname(name).toLowerCase() !== `.${artifactExtension(format)}` ||
    /[:\\]/.test(name)
  )
    fail("LOCAL_SCOPE_UNSAFE_PATH");
  const directory = realpathSync(dirname(path));
  const parent = lstatSync(directory, { bigint: true });
  if (!parent.isDirectory()) fail("LOCAL_SCOPE_UNSAFE_PATH");
  const target = join(directory, name);
  try {
    lstatSync(target);
    fail(`LOCAL_${format.toUpperCase()}_EXISTS`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { path: target, parent: { dev: parent.dev, ino: parent.ino } };
}

export class LocalFiles {
  private scopes = new Map<string, Scope>();
  private artifacts = new Map<
    string,
    { path: string; stat: FileIdentity; binding: string; format: DocumentFormat }
  >();
  private artifactGeneration = 0;
  private userId: number | undefined;
  private creation?: AbortController;
  private generation = 0;
  private binding: string | undefined;

  constructor(
    private readonly verifySession: (session: ScopeSession) => Promise<number>,
  ) {}

  clear(): void {
    this.clearScopes();
    this.artifactGeneration++;
    this.artifacts.clear();
    this.userId = undefined;
  }

  clearScopes(): void {
    this.generation++;
    this.scopes.clear();
    this.creation?.abort();
    this.binding = undefined;
  }

  remove(id: string): void {
    if (typeof id !== "string") fail("LOCAL_SCOPE_INVALID");
    this.generation++;
    this.scopes.delete(id);
    this.creation?.abort();
  }

  private active(generation: number): void {
    if (generation !== this.generation) fail("LOCAL_SCOPE_REVOKED");
  }

  private async identity(
    session: ScopeSession,
    generation: number,
  ): Promise<string> {
    validateSession(session);
    let userId: number;
    try {
      userId = await this.verifySession(session);
      if (!Number.isSafeInteger(userId) || userId <= 0)
        throw new Error("invalid-user");
    } catch {
      this.active(generation);
      this.clearScopes();
      fail("LOCAL_SCOPE_AUTH_FAILED");
    }
    this.active(generation);
    const binding = JSON.stringify([
      userId,
      session.agentId,
      session.conversationId,
    ]);
    if (this.userId !== undefined && this.userId !== userId) {
      this.clear();
      fail("LOCAL_SCOPE_IDENTITY_CHANGED");
    }
    if (this.binding !== undefined && this.binding !== binding) {
      this.clearScopes();
      fail("LOCAL_SCOPE_IDENTITY_CHANGED");
    }
    // Bind before yielding to a picker so concurrent sessions cannot mix grants.
    this.binding = binding;
    this.userId = userId;
    return binding;
  }

  async select(
    request: ScopeSelection,
    pick: () => Promise<string[]>,
  ): Promise<LocalScope[]> {
    if (!request || (request.kind !== "files" && request.kind !== "directory"))
      fail("LOCAL_SCOPE_INVALID");
    const generation = this.generation;
    const binding = await this.identity(request, generation);
    const paths = await pick();
    this.active(generation);
    if (paths.length === 0) return [];
    if (
      paths.length > MAX_FILES ||
      (request.kind === "directory" && paths.length !== 1)
    )
      fail("LOCAL_SCOPE_LIMIT");
    if ((await this.identity(request, generation)) !== binding) {
      this.clear();
      fail("LOCAL_SCOPE_IDENTITY_CHANGED");
    }
    try {
      const selected: Scope[] = [];
      for (const path of paths) {
        const stat = await lstat(path);
        if (
          stat.isSymbolicLink() ||
          !(request.kind === "files" ? stat.isFile() : stat.isDirectory())
        )
          fail("LOCAL_SCOPE_UNSAFE_PATH");
        const canonical = await realpath(path);
        const current = await lstat(canonical);
        if (!sameFile(stat, current)) fail("LOCAL_SCOPE_UNSAFE_PATH");
        const actions =
          request.kind === "files" ? fileActions(canonical) : undefined;
        if (actions?.length === 0) fail("LOCAL_SCOPE_UNSUPPORTED_FILE");
        selected.push({
          id: randomUUID(),
          name: basename(canonical),
          path: canonical,
          kind: request.kind === "files" ? "file" : "directory",
          actions,
          device: stat.dev,
          inode: stat.ino,
        });
      }
      this.active(generation);
      for (const scope of selected) this.scopes.set(scope.id, scope);
      return selected.map(
        ({ device: _device, inode: _inode, ...scope }) => scope,
      );
    } catch (error) {
      this.readError(error);
    }
  }

  private async checkScope(scope: Scope): Promise<void> {
    const stat = await lstat(scope.path);
    if (
      stat.isSymbolicLink() ||
      stat.dev !== scope.device ||
      stat.ino !== scope.inode ||
      (await realpath(scope.path)) !== scope.path
    )
      fail("LOCAL_SCOPE_UNSAFE_PATH");
  }

  private async collect(
    scope: Scope,
    path: string,
    files: File[],
    generation: number,
    format?: DocumentFormat,
  ): Promise<void> {
    this.active(generation);
    await this.checkScope(scope);
    const stat = await lstat(path);
    if (
      stat.isSymbolicLink() ||
      (await realpath(path)) !== path ||
      !contains(scope.path, path)
    )
      fail("LOCAL_SCOPE_UNSAFE_PATH");
    if (stat.isDirectory()) {
      this.active(generation);
      for (const name of (await readdir(path)).sort())
        await this.collect(scope, join(path, name), files, generation, format);
    } else if (stat.isFile()) {
      if (!fileActions(path).includes(format ?? "ask"))
        fail("LOCAL_SCOPE_UNSUPPORTED_FILE");
      if (files.length >= MAX_FILES) fail("LOCAL_SCOPE_LIMIT");
      checkSourceSize(stat.size, format);
      files.push({ path, scope, stat });
    } else fail("LOCAL_SCOPE_UNSAFE_PATH");
  }

  private readError(error: unknown): never {
    if (error instanceof Error && LOCAL_FILE_ERROR.test(error.message))
      throw error;
    fail("LOCAL_SCOPE_READ_FAILED");
  }

  async createArtifact(
    request: ScopeConsumption & Partial<Pick<DocumentCreation, "instruction">>,
    pick: (signal: AbortSignal) => Promise<string | undefined>,
    generate: (text: string, signal: AbortSignal) => Promise<Buffer>,
    publish: ArtifactPublisher,
    decode?: (
      document: Buffer,
      signal: AbortSignal,
      format: DocumentFormat,
    ) => Promise<string>,
    format: DocumentFormat = "docx",
  ): Promise<LocalArtifact | null> {
    if (
      !request ||
      (format !== "ocr" &&
        (typeof request.instruction !== "string" ||
          !request.instruction.trim() ||
          request.instruction.length > 8000)) ||
      this.creation
    )
      fail("LOCAL_SCOPE_INVALID");
    const generation = this.generation;
    const artifactGeneration = this.artifactGeneration;
    const controller = new AbortController();
    let authorizedBinding: string | undefined;
    this.creation = controller;
    try {
      const scopes = await this.takeScopes(request, generation);
      if (format === "ocr" &&
          (scopes.length !== 1 || scopes[0]?.kind !== "file" ||
            !fileActions(scopes[0].path).includes("ocr")))
        fail("LOCAL_SCOPE_UNSUPPORTED_FILE");
      const path = await pick(controller.signal);
      this.active(generation);
      if (!path) return null;
      const output = outputSelection(path, format);
      const context = await this.readScopes(
        request,
        scopes,
        generation,
        decode &&
          ((bytes, sourceFormat) =>
            decode(bytes, controller.signal, sourceFormat)),
        format,
      );
      const text = context.text.trim();
      if (text.length > MAX_CHARACTERS) fail("LOCAL_SCOPE_LIMIT");
      if (!text) fail("LOCAL_SCOPE_EMPTY");
      this.active(generation);
      const document = await generate(text, controller.signal);
      this.active(generation);
      const stat = await publish(
        output,
        document,
        controller.signal,
        async (commit) => {
          const binding = await this.identity(request, generation);
          this.active(generation);
          controller.signal.throwIfAborted();
          // After authorizing the file commit, wait for the publisher's result.
          commit();
          authorizedBinding = binding;
        },
      );
      if (
        !stat ||
        !authorizedBinding ||
        artifactGeneration !== this.artifactGeneration
      )
        return null;
      const id = randomUUID();
      this.artifacts.set(id, {
        path: output.path,
        stat,
        binding: authorizedBinding,
        format,
      });
      return { id, name: basename(output.path) };
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message === "LOCAL_SCOPE_AUTH_FAILED" ||
          error.message === "LOCAL_SCOPE_IDENTITY_CHANGED")
      )
        throw error;
      if (!authorizedBinding) {
        if (
          controller.signal.aborted &&
          artifactGeneration === this.artifactGeneration
        )
          return null;
        this.active(generation);
      }
      if (error instanceof Error && LOCAL_FILE_ERROR.test(error.message))
        throw error;
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        fail(`LOCAL_${format.toUpperCase()}_EXISTS`);
      return fail(`LOCAL_${format.toUpperCase()}_SAVE_FAILED`);
    } finally {
      if (this.creation === controller) this.creation = undefined;
    }
  }

  async openArtifact(
    request: ScopeSession & { id: string },
    openFile: (path: string) => Promise<string>,
  ): Promise<void> {
    const generation = this.generation;
    const binding = await this.identity(request, generation);
    this.active(generation);
    const result = this.artifacts.get(request.id);
    if (result?.binding !== binding) fail("LOCAL_SCOPE_REVOKED");
    const errorCode = `LOCAL_${result.format.toUpperCase()}_OPEN_FAILED`;
    try {
      const file = lstatSync(result.path, { bigint: true });
      if (
        !file.isFile() ||
        file.dev !== result.stat.dev ||
        file.ino !== result.stat.ino ||
        realpathSync(result.path) !== result.path
      )
        fail("LOCAL_SCOPE_UNSAFE_PATH");
      if (await openFile(result.path)) fail(errorCode);
    } catch (error) {
      if (error instanceof Error && error.message === "LOCAL_SCOPE_UNSAFE_PATH")
        throw error;
      fail(errorCode);
    }
  }

  private async takeScopes(
    request: ScopeConsumption,
    generation: number,
  ): Promise<Scope[]> {
    if (
      !request ||
      !Array.isArray(request.ids) ||
      request.ids.length === 0 ||
      request.ids.length > MAX_FILES ||
      request.ids.some((id) => typeof id !== "string") ||
      new Set(request.ids).size !== request.ids.length
    )
      fail("LOCAL_SCOPE_INVALID");
    await this.identity(request, generation);
    const scopes = request.ids.map(
      (id) => this.scopes.get(id) ?? fail("LOCAL_SCOPE_REVOKED"),
    );
    // Reserve a selection before yielding so it cannot be used twice.
    for (const id of request.ids) this.scopes.delete(id);
    return scopes;
  }

  async consume(request: ScopeConsumption): Promise<LocalContext> {
    const generation = this.generation;
    const scopes = await this.takeScopes(request, generation);
    return this.readScopes(request, scopes, generation);
  }

  private async readScopes(
    request: ScopeConsumption,
    scopes: Scope[],
    generation: number,
    decode?: (document: Buffer, format: DocumentFormat) => Promise<string>,
    format?: DocumentFormat,
  ): Promise<LocalContext> {
    try {
      const files: File[] = [];
      for (const scope of scopes)
        await this.collect(
          scope,
          scope.path,
          files,
          generation,
          decode ? format : undefined,
        );
      if (files.length === 0) fail("LOCAL_SCOPE_EMPTY");
      const contents: string[] = [];
      let characters = 0;
      let hasPresentationText = false;
      for (const file of files) {
        await this.identity(request, generation);
        await this.checkScope(file.scope);
        if ((await realpath(file.path)) !== file.path)
          fail("LOCAL_SCOPE_UNSAFE_PATH");
        this.active(generation);
        const handle = await open(
          file.path,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
        );
        try {
          this.active(generation);
          const before = await handle.stat();
          if (!sameFile(before, file.stat) || !before.isFile())
            fail("LOCAL_SCOPE_UNSAFE_PATH");
          checkSourceSize(before.size, format);
          const bytes = Buffer.alloc(before.size + 1);
          let offset = 0;
          while (offset < bytes.length) {
            this.active(generation);
            const { bytesRead } = await handle.read(
              bytes,
              offset,
              bytes.length - offset,
              offset,
            );
            if (bytesRead === 0) break;
            offset += bytesRead;
          }
          this.active(generation);
          checkSourceSize(offset, format);
          const after = await handle.stat();
          if (
            offset !== before.size ||
            after.size !== before.size ||
            after.mtimeMs !== before.mtimeMs
          )
            fail("LOCAL_SCOPE_UNSAFE_PATH");
          let content: string;
          const extension = extname(file.path).toLowerCase();
          const sourceFormat =
            format === "pptx" && extension === ".docx" ? "docx" : format;
          if (
            decode && sourceFormat &&
            extension === (sourceFormat === "ocr" ? ".pdf" : `.${sourceFormat}`)
          ) {
            this.active(generation);
            content = await decode(bytes.subarray(0, offset), sourceFormat);
          } else {
            try {
              content = new TextDecoder("utf-8", { fatal: true }).decode(
                bytes.subarray(0, offset),
              );
            } catch {
              fail("LOCAL_SCOPE_UNSUPPORTED_FILE");
            }
          }
          if (content.includes("\0")) fail("LOCAL_SCOPE_UNSUPPORTED_FILE");
          if (format === "xlsx") {
            content = JSON.stringify({
              name: basename(file.path),
              workbook: JSON.parse(content),
            });
          } else if (format === "pptx") {
            if (extension === ".csv" && !hasValidCsvFields(content))
              throw new InvalidPptxCsv(basename(file.path));
            hasPresentationText ||= !!content.trim();
            content = JSON.stringify({
              name: basename(file.path),
              text: content,
            });
          }
          characters += content.length;
          if (characters > MAX_CHARACTERS) fail("LOCAL_SCOPE_LIMIT");
          await this.checkScope(file.scope);
          if ((await realpath(file.path)) !== file.path)
            fail("LOCAL_SCOPE_UNSAFE_PATH");
          contents.push(content);
        } finally {
          await handle.close();
        }
      }
      await this.identity(request, generation);
      if (format === "pptx" && !hasPresentationText) fail("LOCAL_SCOPE_EMPTY");
      return {
        text:
          format === "xlsx" || format === "pptx"
            ? `[${contents.join(",")}]`
            : contents.join("\n\n"),
        sources: files.map((file) => ({
          name: basename(file.path),
          path: file.path,
        })),
      };
    } catch (error) {
      this.readError(error);
    }
  }
}
