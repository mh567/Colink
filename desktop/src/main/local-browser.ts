import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  mkdtemp,
  open,
  realpath,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type {
  BrowserForm,
  BrowserFormField,
  BrowserFormOutcome,
  BrowserFormReceipt,
  BrowserFormAcknowledgment,
  BrowserFormReview,
  BrowserFormSubmission,
  BrowserFormSuggestion,
  BrowserFormValue,
  LocalBrowserPage,
  LocalBrowserRead,
  ScopeSession,
} from "../shared/bridge.js";
import {
  sendBrowserSubmission,
  type BrowserSubmission,
} from "./browser-submit.js";
import { portableLaunch, windowsJobArguments } from "./sidecar.js";

type Command =
  | { action: "open" | "list" | "discard_query" }
  | {
      action:
        | "activate_query"
        | "prepare_query"
        | "query_prepared"
        | "verified_forms";
      tab_id: string;
      url: string;
    }
  | (FormTarget & { action: "form_snapshot" })
  | (FormTarget & {
      action: "submit_verified_form";
      snapshot_id: string;
      values: Record<string, BrowserFormValue>;
    });

type FormTarget = {
  tab_id: string;
  url: string;
  form_id: string;
  submit_id: string;
};

type WorkerPage = Omit<LocalBrowserPage, "selection">;
type Reply = {
  tabs?: WorkerPage[];
  url?: string;
  text?: string;
  incomplete?: boolean;
  error?: string;
  forms?: BrowserForm[];
  form_id?: string;
  submit_id?: string;
  snapshot_id?: string;
  form_label?: string;
  submit_label?: string;
  action_url?: string;
  method?: string;
  target?: string;
  fields?: BrowserFormField[];
  submission?: BrowserSubmission;
};

interface Worker {
  send(command: Command): Promise<Reply>;
  stop(): void | Promise<void>;
}

interface SubmissionReceipt {
  pending(): Promise<BrowserFormReceipt | undefined>;
  reserve(receipt: BrowserFormReceipt): Promise<void>;
  clear(): Promise<void>;
}

export function browserSubmissionReceipt(
  root: string,
  server: string,
  userId: number,
  bundled: boolean,
): SubmissionReceipt {
  // A fixed-length filename keeps server URLs out of paths and isolates equal user IDs across servers.
  const namespace = bundled
    ? "bundled"
    : createHash("sha256").update(server).digest("hex");
  const path = join(root, `browser-pending-${namespace}-${userId}`);
  const missing = (error: unknown) =>
    (error as NodeJS.ErrnoException).code === "ENOENT";
  return {
    async pending() {
      try {
        const handle = await open(
          path,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
        );
        try {
          const entry = await handle.stat();
          if (!entry.isFile() || entry.size > 32768)
            throw new Error("BROWSER_TASK_FAILED");
          const receipt = JSON.parse(
            await handle.readFile("utf8"),
          ) as BrowserFormReceipt;
          if (
            typeof receipt?.id !== "string" ||
            typeof receipt.destination !== "string"
          )
            throw new Error("BROWSER_TASK_FAILED");
          return receipt;
        } finally {
          await handle.close();
        }
      } catch (error) {
        if (missing(error)) return undefined;
        throw error;
      }
    },
    async reserve(receipt) {
      const temporary = `${path}-${receipt.id}`;
      try {
        await writeFile(temporary, JSON.stringify(receipt), {
          flag: "wx",
          mode: 0o600,
          flush: true,
        });
        await link(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
    },
    async clear() {
      try {
        await unlink(path);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    },
  };
}

export class LocalBrowser {
  private active?: { userId: number; worker: Worker };
  private listed?: { scope: string; pages: LocalBrowserPage[] };
  private prepared?: LocalBrowserPage;
  private formList?: { page: LocalBrowserPage; forms: BrowserForm[] };
  private review?: {
    page: LocalBrowserPage;
    details: BrowserFormReview;
    command: Extract<Command, { action: "submit_verified_form" }>;
  };
  private revision = 0;
  private selection = 0;
  private busy = false;
  private closing = Promise.resolve(true);
  private opening?: Promise<void>;

  constructor(
    private readonly verify: (scope: ScopeSession) => Promise<number>,
    private readonly start: () => Promise<Worker>,
    private readonly receipt?: (userId: number) => SubmissionReceipt,
    private readonly dispatch = sendBrowserSubmission,
  ) {}

  clear(keepBrowser = false): void {
    this.revision++;
    this.listed = undefined;
    this.prepared = undefined;
    this.clearForm();
    if (!keepBrowser) {
      if (this.active) this.stop(this.active.worker);
      this.active = undefined;
    }
  }

  private clearForm(): void {
    this.formList = undefined;
    this.review = undefined;
  }

  async shutdown(): Promise<void> {
    this.clear();
    await this.opening?.catch(() => {});
    await this.waitForCleanup();
  }

  private stop(worker: Worker): void {
    const stopped = Promise.resolve().then(() => worker.stop());
    this.closing = Promise.allSettled([this.closing, stopped]).then(
      ([previous, current]) =>
        previous.status === "fulfilled" &&
        previous.value &&
        current.status === "fulfilled",
    );
  }

  private async waitForCleanup(): Promise<void> {
    if (!(await this.closing)) throw new Error("BROWSER_CLEANUP_FAILED");
  }

  private async run<T>(
    scope: ScopeSession,
    operation: (userId: number, check: () => void) => Promise<T>,
  ): Promise<T> {
    if (
      !scope ||
      [scope.accessToken, scope.agentId, scope.conversationId].some(
        (value) => typeof value !== "string" || !value || value.length > 8192,
      ) ||
      scope.agentId.startsWith("bridge:")
    )
      throw new Error("BROWSER_NOT_AUTHORIZED");
    if (this.busy) throw new Error("BROWSER_TASK_FAILED");
    this.busy = true;
    const revision = this.revision;
    const check = () => {
      if (revision !== this.revision) throw new Error("BROWSER_NOT_AUTHORIZED");
    };
    try {
      const userId = await this.authorize(scope, check);
      return await operation(userId, check);
    } finally {
      this.busy = false;
    }
  }

  private async authorize(
    scope: ScopeSession,
    check: () => void,
  ): Promise<number> {
    const userId = await this.verify(scope).catch(() => {
      check();
      this.clear();
      throw new Error("BROWSER_NOT_AUTHORIZED");
    });
    check();
    return userId;
  }

  private owned(userId: number): Worker {
    if (!this.active) throw new Error("BROWSER_NOT_OPEN");
    if (this.active.userId !== userId)
      throw new Error("BROWSER_NOT_AUTHORIZED");
    return this.active.worker;
  }

  open(scope: ScopeSession): Promise<void> {
    if (this.opening) return Promise.reject(new Error("BROWSER_TASK_FAILED"));
    const opening = this.run(scope, async (userId, check) => {
      this.listed = undefined;
      this.prepared = undefined;
      this.clearForm();
      if (this.active?.userId !== userId) {
        if (this.active) this.stop(this.active.worker);
        this.active = undefined;
        await this.waitForCleanup();
        check();
        const worker = await this.start();
        try {
          check();
        } catch (error) {
          this.stop(worker);
          throw error;
        }
        this.active = { userId, worker };
      }
      const worker = this.active.worker;
      try {
        if ((await this.authorize(scope, check)) !== userId)
          throw new Error("BROWSER_NOT_AUTHORIZED");
        await worker.send({ action: "open" });
        check();
      } catch (error) {
        if (this.active?.worker === worker) this.clear();
        throw error;
      }
    });
    this.opening = opening.finally(() => {
      this.opening = undefined;
    });
    return this.opening;
  }

  list(scope: ScopeSession): Promise<LocalBrowserPage[]> {
    return this.run(scope, async (userId, check) => {
      const worker = this.owned(userId);
      this.listed = undefined;
      this.prepared = undefined;
      this.clearForm();
      const { tabs } = await worker.send({ action: "list" });
      check();
      if (!Array.isArray(tabs)) throw new Error("BROWSER_TASK_FAILED");
      const selection = ++this.selection;
      const pages = tabs
        .filter(
          (page) =>
            typeof page.id === "string" &&
            typeof page.title === "string" &&
            typeof page.url === "string" &&
            /^https?:\/\//.test(page.url) &&
            page.url.length <= 8192,
        )
        .map((page) => ({ ...page, selection }));
      this.listed = { scope: conversation(scope), pages };
      return pages;
    });
  }

  private selectedPage(request: LocalBrowserRead): LocalBrowserPage {
    const listed = this.listed;
    const page = listed?.pages.find(
      (item) =>
        item.id === request.page?.id &&
        item.url === request.page?.url &&
        item.selection === request.page?.selection,
    );
    if (!page || listed?.scope !== conversation(request))
      throw new Error("BROWSER_READ_BLOCKED");
    return page;
  }

  activate(request: LocalBrowserRead, foreground = true): Promise<void> {
    return this.run(request, async (userId, check) => {
      const worker = this.owned(userId);
      const page = this.selectedPage(request);
      const target = { tab_id: page.id, url: page.url };
      this.prepared = undefined;
      this.clearForm();
      if (foreground) {
        await worker.send({ action: "activate_query", ...target });
        check();
      }
      await worker.send({ action: "prepare_query", ...target });
      check();
      this.prepared = page;
    });
  }

  read(
    request: LocalBrowserRead,
    confirm: (page: LocalBrowserPage) => Promise<boolean>,
  ): Promise<{ text: string; incomplete: boolean } | null> {
    return this.run(request, async (userId, check) => {
      const worker = this.owned(userId);
      const page = this.selectedPage(request);
      if (this.prepared !== page) throw new Error("BROWSER_READ_BLOCKED");
      const target = { tab_id: page.id, url: page.url };
      this.prepared = undefined;
      this.clearForm();
      let confirmed = false;
      try {
        check();
        if (await confirm(page)) {
          check();
          confirmed = true;
        }
      } finally {
        if (!confirmed && this.active?.worker === worker)
          await worker.send({ action: "discard_query" });
      }
      if (!confirmed) return null;
      this.listed = undefined;
      if ((await this.authorize(request, check)) !== userId)
        throw new Error("BROWSER_NOT_AUTHORIZED");
      const result = await worker.send({
        action: "query_prepared",
        ...target,
      });
      if ((await this.authorize(request, check)) !== userId)
        throw new Error("BROWSER_NOT_AUTHORIZED");
      if (
        result.url !== page.url ||
        typeof result.text !== "string" ||
        !result.text ||
        typeof result.incomplete !== "boolean"
      )
        throw new Error("BROWSER_READ_BLOCKED");
      return { text: result.text, incomplete: result.incomplete };
    });
  }

  forms(request: LocalBrowserRead): Promise<BrowserForm[]> {
    return this.run(request, async (userId, check) => {
      const worker = this.owned(userId);
      const page = this.selectedPage(request);
      this.prepared = undefined;
      this.clearForm();
      if (await this.receipt?.(userId).pending())
        throw new Error("BROWSER_FORM_OUTCOME_UNKNOWN");
      check();
      const result = await worker.send({
        action: "verified_forms",
        tab_id: page.id,
        url: page.url,
      });
      check();
      if (result.url !== page.url || !Array.isArray(result.forms))
        throw new Error("BROWSER_READ_BLOCKED");
      const forms = result.forms.map(({ id, label, submitters }) => ({
        id,
        label,
        submitters,
      }));
      this.formList = { page, forms };
      return forms;
    });
  }

  suggestForm(
    request: BrowserFormSuggestion,
    suggest: (
      instruction: string,
      fields: BrowserFormField[],
    ) => Promise<unknown>,
  ): Promise<BrowserFormReview> {
    return this.run(request, async (userId, check) => {
      const worker = this.owned(userId);
      const page = this.selectedPage(request);
      this.review = undefined;
      const form = this.formList?.forms.find(({ id }) => id === request.formId);
      const submitter = form?.submitters.find(
        ({ id }) => id === request.submitId,
      );
      if (this.formList?.page !== page || !form || !submitter)
        throw new Error("BROWSER_FORM_STALE");
      const instruction =
        typeof request.instruction === "string" && request.instruction.trim();
      if (!instruction || instruction.length > 8000)
        throw new Error("BROWSER_INVALID_REQUEST");
      const target = {
        tab_id: page.id,
        url: page.url,
        form_id: form.id,
        submit_id: submitter.id,
      };
      const snapshot = await worker.send({
        action: "form_snapshot",
        ...target,
      });
      check();
      if (
        snapshot.url !== page.url ||
        snapshot.form_id !== form.id ||
        snapshot.submit_id !== submitter.id ||
        !snapshot.snapshot_id ||
        snapshot.form_label !== form.label ||
        snapshot.submit_label !== submitter.label ||
        snapshot.action_url !== submitter.action_url ||
        snapshot.method !== submitter.method ||
        snapshot.target !== submitter.target ||
        !Array.isArray(snapshot.fields)
      )
        throw new Error("BROWSER_FORM_STALE");
      if ((await this.authorize(request, check)) !== userId)
        throw new Error("BROWSER_NOT_AUTHORIZED");
      const proposed = await suggest(instruction, snapshot.fields);
      check();
      if (!proposed || typeof proposed !== "object" || Array.isArray(proposed))
        throw new Error("BROWSER_FORM_SUGGEST_FAILED");
      const values: Record<string, BrowserFormValue> = Object.create(null);
      const changes: BrowserFormReview["changes"] = [];
      for (const [id, value] of Object.entries(proposed)) {
        const field = snapshot.fields.find((field) => field.id === id);
        if (
          !field ||
          (field.type === "checkbox"
            ? typeof value !== "boolean"
            : typeof value !== "string") ||
          ((field.type === "radio" || field.type === "select") &&
            !field.options.some((option) => option.value === value))
        )
          throw new Error("BROWSER_FORM_SUGGEST_FAILED");
        if (field.value === value) continue;
        values[id] = value;
        changes.push({ label: field.label, before: field.value, after: value });
      }
      if (!changes.length) throw new Error("BROWSER_FORM_NO_CHANGES");
      const details = {
        id: ++this.selection,
        form: form.label,
        destination: submitter,
        changes,
      };
      this.review = {
        page,
        details,
        command: {
          action: "submit_verified_form",
          ...target,
          snapshot_id: snapshot.snapshot_id,
          values,
        },
      };
      return details;
    });
  }

  submitForm(
    request: BrowserFormSubmission,
    confirm: (
      review: BrowserFormReview,
      page: LocalBrowserPage,
    ) => Promise<boolean>,
  ): Promise<BrowserFormOutcome> {
    return this.run(request, async (userId, check) => {
      const worker = this.owned(userId);
      const page = this.selectedPage(request);
      const review = this.review;
      if (
        !review ||
        review.page !== page ||
        request.review !== review.details.id
      )
        throw new Error("BROWSER_FORM_STALE");
      this.clearForm();
      const receipt = this.receipt?.(userId);
      if (await receipt?.pending())
        throw new Error("BROWSER_FORM_OUTCOME_UNKNOWN");
      check();
      if (!(await confirm(review.details, page))) return "cancelled";
      check();
      if ((await this.authorize(request, check)) !== userId)
        throw new Error("BROWSER_NOT_AUTHORIZED");
      const address = new URL(review.details.destination.action_url);
      address.search = "";
      address.hash = "";
      await receipt?.reserve({ id: randomUUID(), destination: address.href });
      let submission: BrowserSubmission;
      try {
        check();
        if ((await this.authorize(request, check)) !== userId)
          throw new Error("BROWSER_NOT_AUTHORIZED");
        const prepared = (await worker.send(review.command)).submission;
        if (!prepared) throw new Error("BROWSER_FORM_STALE");
        check();
        submission = prepared;
      } catch (error) {
        await receipt?.clear();
        throw error;
      }
      let outcome: BrowserFormOutcome;
      try {
        outcome = (await this.dispatch(
          submission,
          review.details.destination,
          page.url,
        ))
          ? "action_sent"
          : "outcome_unknown";
      } catch (error) {
        outcome =
          error instanceof Error && error.message === "BROWSER_FORM_STALE"
            ? "stale"
            : "outcome_unknown";
      }
      if (outcome !== "outcome_unknown") {
        try {
          await receipt?.clear();
        } catch {
          return "outcome_unknown";
        }
      }
      return outcome;
    });
  }

  pendingForm(
    request: LocalBrowserRead,
  ): Promise<BrowserFormReceipt | undefined> {
    return this.run(request, async (userId, check) => {
      this.owned(userId);
      this.selectedPage(request);
      const pending = await this.receipt?.(userId).pending();
      check();
      return pending;
    });
  }

  acknowledgeForm(request: BrowserFormAcknowledgment): Promise<void> {
    return this.run(request, async (userId, check) => {
      this.owned(userId);
      this.selectedPage(request);
      this.clearForm();
      const receipt = this.receipt?.(userId);
      const pending = await receipt?.pending();
      if (!pending || pending.id !== request.receiptId)
        throw new Error("BROWSER_FORM_STALE");
      check();
      await receipt!.clear();
    });
  }
}

function conversation(scope: ScopeSession): string {
  return JSON.stringify([scope.agentId, scope.conversationId]);
}

export async function startBrowserWorker(
  portable: string,
  dataRoot: string,
): Promise<Worker> {
  const launch = await portableLaunch(portable).catch(() => {
    throw new Error("BROWSER_RUNTIME_UNAVAILABLE");
  });
  const runner = join(launch.cwd, "browser", "runner.py");
  const valid = await Promise.all([realpath(runner), stat(runner)]).then(
    ([path, info]) => path === runner && info.isFile(),
    () => false,
  );
  if (!valid) throw new Error("BROWSER_RUNTIME_UNAVAILABLE");
  const profile = await mkdtemp(join(dataRoot, "browser-"));
  const windows = process.platform === "win32";
  const args = ["--private-debug-pipe", "--verified-forms", "--profile", profile];
  // Pass desktop and browser discovery settings without inheriting service credentials.
  const env: NodeJS.ProcessEnv = { PYTHONUTF8: "1" };
  for (const key of [
    "SystemRoot",
    "SYSTEMDRIVE",
    "USERPROFILE",
    "LOCALAPPDATA",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "ProgramW6432",
    "TEMP",
    "TMP",
    "TMPDIR",
    "PATH",
    "HOME",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "LANG",
    "LC_ALL",
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const child = spawn(
    launch.executable,
    windows ? windowsJobArguments(runner, args) : ["-I", "-B", runner, ...args],
    {
      cwd: launch.cwd,
      env,
      detached: !windows,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  let pending: { finish: (error?: Error, reply?: Reply) => void } | undefined;
  let output = "";
  let stopped = false;
  let forceStop: NodeJS.Timeout | undefined;
  let finished!: (cleaned: boolean) => void;
  const closed = new Promise<boolean>((resolve) => {
    finished = resolve;
  });
  const kill = () => {
    if (windows) child.kill();
    else if (child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    pending?.finish(new Error("BROWSER_NOT_OPEN"));
    child.stdin.end();
    forceStop = setTimeout(kill, 7000);
    forceStop.unref();
  };
  child.on(
    "error",
    () => pending?.finish(new Error("BROWSER_RUNTIME_UNAVAILABLE")),
  );
  child.stdin.on("error", () => stop());
  child.on("close", () => {
    stopped = true;
    clearTimeout(forceStop);
    if (!windows) kill();
    pending?.finish(new Error("BROWSER_NOT_OPEN"));
    void rm(profile, { force: true, recursive: true, maxRetries: 3 }).then(
      () => finished(true),
      () => finished(false),
    );
  });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    if (!pending || (output += chunk).length > 1024 * 1024) {
      stop();
      return;
    }
    if (!output.includes("\n")) return;
    const response = output;
    output = "";
    try {
      const result = JSON.parse(response) as Reply;
      if (!result || typeof result !== "object") throw new Error();
      if (result.error) {
        const code = /^BROWSER_[A-Z_]+$/.test(result.error)
          ? result.error
          : "BROWSER_TASK_FAILED";
        pending.finish(new Error(code));
      } else pending.finish(undefined, result);
    } catch {
      pending?.finish(new Error("BROWSER_TASK_FAILED"));
      stop();
    }
  });
  return {
    send: (command) =>
      new Promise<Reply>((resolve, reject) => {
        if (stopped || pending) {
          reject(new Error("BROWSER_NOT_OPEN"));
          return;
        }
        const timer = setTimeout(() => {
          pending?.finish(new Error("BROWSER_TIMEOUT"));
          stop();
        }, 35_000);
        pending = {
          finish(error, result) {
            clearTimeout(timer);
            pending = undefined;
            if (error) reject(error);
            else resolve(result!);
          },
        };
        child.stdin.write(`${JSON.stringify(command)}\n`);
      }),
    stop: async () => {
      stop();
      if (!(await closed)) throw new Error("BROWSER_CLEANUP_FAILED");
    },
  };
}
