import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type {
  LocalBrowserPage,
  LocalBrowserRead,
  ScopeSession,
} from "../shared/bridge.js";
import { portableLaunch, windowsJobArguments } from "./sidecar.js";

type Command =
  | { action: "open" | "list" | "discard_query" }
  | {
      action: "activate_query" | "prepare_query" | "query_prepared";
      tab_id: string;
      url: string;
    };

type WorkerPage = Omit<LocalBrowserPage, "selection">;
type Reply = {
  tabs?: WorkerPage[];
  url?: string;
  text?: string;
  incomplete?: boolean;
  error?: string;
};

interface Worker {
  send(command: Command): Promise<Reply>;
  stop(): void | Promise<void>;
}

export class LocalBrowser {
  private active?: { userId: number; worker: Worker };
  private listed?: { scope: string; pages: LocalBrowserPage[] };
  private prepared?: LocalBrowserPage;
  private revision = 0;
  private selection = 0;
  private busy = false;
  private closing = Promise.resolve(true);
  private opening?: Promise<void>;

  constructor(
    private readonly verify: (scope: ScopeSession) => Promise<number>,
    private readonly start: () => Promise<Worker>,
  ) {}

  clear(keepBrowser = false): void {
    this.revision++;
    this.listed = undefined;
    this.prepared = undefined;
    if (!keepBrowser) {
      if (this.active) this.stop(this.active.worker);
      this.active = undefined;
    }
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
  const args = ["--private-debug-pipe", "--profile", profile];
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
    void rm(profile, { force: true, recursive: true, maxRetries: 3 })
      .then(() => finished(true), () => finished(false));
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
