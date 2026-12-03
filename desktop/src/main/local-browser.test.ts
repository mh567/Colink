import { strict as assert } from "node:assert";
import { test } from "node:test";

import { LocalBrowser } from "./local-browser.js";
const scope = {
  accessToken: "alice",
  agentId: "agent",
  conversationId: "thread",
};
const page = {
  id: "tab-1",
  title: "Orders",
  url: "https://intranet.example/orders",
};

function fixture() {
  const commands: Array<Record<string, unknown>> = [];
  let stopped = 0;
  let authorized = true;
  const browser = new LocalBrowser(
    async (request: typeof scope) => {
      if (!authorized) throw new Error("session revoked");
      return request.accessToken === "alice" ? 1 : 2;
    },
    async () => ({
      async send(command: Record<string, unknown>) {
        commands.push(command);
        if (command.action === "query_prepared") {
          return {
            title: page.title,
            url: page.url,
            text: "Order DEMO-42: 18 units",
            incomplete: false,
          };
        }
        return { tabs: [page] };
      },
      stop() {
        stopped++;
      },
    }),
  );
  return {
    browser,
    commands,
    stopped: () => stopped,
    revoke: () => {
      authorized = false;
    },
  };
}

test("reads only the listed page after confirmation and never reads for a different employee", async () => {
  const { browser, commands } = fixture();
  await browser.open(scope);
  const [selected] = await browser.list(scope);
  assert.deepEqual(selected, { ...page, selection: 1 });
  await browser.activate({ ...scope, page: selected }, false);
  await assert.rejects(
    browser.read(
      { ...scope, accessToken: "bob", page: selected },
      async () => true,
    ),
    /BROWSER_NOT_AUTHORIZED/,
  );
  assert.equal(
    await browser.read({ ...scope, page: selected }, async () => false),
    null,
  );
  assert.deepEqual(
    commands.map(({ action }) => action),
    ["open", "list", "prepare_query", "discard_query"],
  );
  await browser.activate({ ...scope, page: selected }, false);
  assert.deepEqual(
    await browser.read({ ...scope, page: selected }, async () => true),
    {
      text: "Order DEMO-42: 18 units",
      incomplete: false,
    },
  );
  await assert.rejects(
    browser.read({ ...scope, page: selected }, async () => true),
    /BROWSER_READ_BLOCKED/,
  );
});

test("rechecks authorization after confirmation before reading page text", async () => {
  const { browser, commands, revoke, stopped } = fixture();
  await browser.open(scope);
  const [selected] = await browser.list(scope);
  await browser.activate({ ...scope, page: selected }, false);
  await assert.rejects(
    browser.read({ ...scope, page: selected }, async () => {
      revoke();
      return true;
    }),
    /BROWSER_NOT_AUTHORIZED/,
  );
  assert.deepEqual(
    commands.map(({ action }) => action),
    ["open", "list", "prepare_query"],
  );
  assert.equal(stopped(), 1);
});

test("activation targets only the listed tab of the current conversation", async () => {
  const { browser, commands } = fixture();
  await browser.open(scope);
  const [selected] = await browser.list(scope);
  await assert.rejects(
    browser.activate({ ...scope, conversationId: "another", page: selected }),
    /BROWSER_READ_BLOCKED/,
  );
  await browser.activate({ ...scope, page: selected });
  assert.deepEqual(commands.slice(2), [
    { action: "activate_query", tab_id: page.id, url: page.url },
    { action: "prepare_query", tab_id: page.id, url: page.url },
  ]);
});

test("binds the chosen page before the employee sends the question", async () => {
  let record = "first";
  let prepared = "";
  const browser = new LocalBrowser(async () => 1, async () => ({
    async send({ action }) {
      if (action === "prepare_query") prepared = record;
      if (action === "query_prepared") {
        if (prepared !== record) throw new Error("BROWSER_READ_BLOCKED");
        return { url: page.url, text: record, incomplete: false };
      }
      return { tabs: [page] };
    },
    stop() {},
  }));
  await browser.open(scope);
  const [selected] = await browser.list(scope);
  await browser.activate({ ...scope, page: selected });
  record = "second";
  await assert.rejects(
    browser.read({ ...scope, page: selected }, async () => true),
    /BROWSER_READ_BLOCKED/,
  );
});

test("a failed login profile cleanup blocks the next employee's browser", async () => {
  let workers = 0;
  const browser = new LocalBrowser(
    async ({ accessToken }) => (accessToken === "alice" ? 1 : 2),
    async () => {
      workers++;
      return {
        send: async () => ({}),
        stop: async () => {
          throw new Error("profile is locked");
        },
      };
    },
  );
  await browser.open(scope);
  await assert.rejects(
    browser.open({ ...scope, accessToken: "bob" }),
    /BROWSER_CLEANUP_FAILED/,
  );
  assert.equal(workers, 1);
  await assert.rejects(browser.shutdown(), /BROWSER_CLEANUP_FAILED/);
});

test("waits for the previous employee's browser to close before opening another", async () => {
  let finishClose!: () => void;
  let notifyClosing!: () => void;
  const closing = new Promise<void>((resolve) => {
    notifyClosing = resolve;
  });
  const closed = new Promise<void>((resolve) => {
    finishClose = resolve;
  });
  let workers = 0;
  const browser = new LocalBrowser(
    async (request) => (request.accessToken === "alice" ? 1 : 2),
    async () => {
      workers++;
      return {
        send: async () => ({}),
        stop: () => {
          notifyClosing();
          return closed;
        },
      };
    },
  );
  await browser.open(scope);
  const switched = browser.open({ ...scope, accessToken: "bob" });
  await closing;
  try {
    assert.equal(workers, 1);
  } finally {
    finishClose();
    await switched;
    await browser.shutdown();
  }
  assert.equal(workers, 2);
});

test("shutdown waits for a pending worker to be disposed without opening it", async () => {
  let finishStart!: () => void;
  let notifyStarting!: () => void;
  const starting = new Promise<void>((resolve) => {
    notifyStarting = resolve;
  });
  const startingWorker = new Promise<void>((resolve) => {
    finishStart = resolve;
  });
  let opened = false;
  let stopped = false;
  const browser = new LocalBrowser(
    async () => 1,
    async () => {
      notifyStarting();
      await startingWorker;
      return {
        send: async () => {
          opened = true;
          return {};
        },
        stop: () => {
          stopped = true;
        },
      };
    },
  );
  const open = assert.rejects(browser.open(scope), /BROWSER_NOT_AUTHORIZED/);
  await starting;
  const shutdown = browser.shutdown().then(() => assert.equal(stopped, true));
  finishStart();
  await Promise.all([open, shutdown]);
  assert.equal(opened, false);
});
