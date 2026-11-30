import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askLocalMaterial } from "../../../api/desktop";
import { setAuthToken, UNAUTHORIZED_EVENT } from "../../../api/request";
import { useChatLocalFiles } from "./useChatLocalFiles";

vi.mock("../../../api/desktop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../api/desktop")>()),
  askLocalMaterial: vi.fn(),
}));

describe("local material in a conversation", () => {
  const ask = vi.mocked(askLocalMaterial);
  const endpoint =
    "https://colink.example.test/office/api/agents/agent-1/chat/local-material";
  const native = {
    materialEndpoint: vi.fn(async () => endpoint),
    select: vi.fn(),
    remove: vi.fn(async () => undefined),
    clear: vi.fn(async () => undefined),
    consume: vi.fn(),
    createDocx: vi.fn(),
    openDocx: vi.fn(),
  };
  const scope = {
    id: "scope-1",
    name: "纪要.txt",
    path: "/selected/纪要.txt",
    kind: "file" as const,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    setAuthToken("session-token");
    window.colinkDesktop = { localFiles: native };
    native.select.mockResolvedValue([scope]);
    ask.mockResolvedValue({ text: "下周一交付。" });
    native.consume.mockResolvedValue({
      text: "会议决定下周一交付。",
      sources: [{ name: scope.name, path: scope.path }],
    });
  });

  it("waits for the native outcome when cancel overlaps a save", async () => {
    const saved = { id: "saved", name: "汇总.docx" };
    let finish!: (outcome: typeof saved) => void;
    native.createDocx.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { result } = renderHook(() =>
      useChatLocalFiles("agent-1", "thread-1"),
    );
    await act(async () => {
      await result.current.select("files");
    });
    let creation!: Promise<void>;
    act(() => {
      creation = result.current.createArtifact("docx", "整理资料");
    });

    act(() => {
      result.current.cancel();
    });

    expect(result.current.busy).toBe(true);
    expect(result.current.artifactStatus).toBe("cancelling");
    await act(async () => {
      finish(saved);
      await creation;
    });
    expect(result.current.artifacts).toEqual([saved]);
    expect(result.current.artifactStatus).toBe("saved");
  });

  it("keeps previous completed DOCX files after a later attempt is cancelled", async () => {
    const first = { id: "first", name: "一.docx" };
    const second = { id: "second", name: "二.docx" };
    native.createDocx
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second)
      .mockResolvedValueOnce(null);
    const { result } = renderHook(() =>
      useChatLocalFiles("agent-1", "thread-1"),
    );
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await act(async () => {
        await result.current.select("files");
      });
      await act(async () => {
        await result.current.createArtifact("docx", "整理资料");
      });
    }
    expect(result.current.artifacts).toEqual([first, second]);
    expect(result.current.artifactStatus).toBe("cancelled");
  });

  it("drops saved DOCX access when a new blank conversation starts", async () => {
    native.createDocx.mockResolvedValueOnce({
      id: "old-draft",
      name: "一.docx",
    });
    const { result } = renderHook(() => useChatLocalFiles("agent-1", null));
    await act(async () => {
      await result.current.select("files");
    });
    await act(async () => {
      await result.current.createArtifact("docx", "整理资料");
    });
    expect(result.current.artifacts).toHaveLength(1);

    act(() => {
      result.current.newConversation();
    });

    expect(result.current.artifacts).toEqual([]);
  });

  afterEach(() => {
    delete window.colinkDesktop;
    vi.unstubAllGlobals();
  });

  it("supports an HTTP client without crypto.randomUUID", async () => {
    vi.stubGlobal("crypto", {
      getRandomValues: crypto.getRandomValues.bind(crypto),
    });
    const { result } = renderHook(() => useChatLocalFiles("agent-1", null));
    await act(async () => {
      await result.current.select("files");
    });
    expect(result.current.scopes).toEqual([scope]);
    expect(native.select).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: expect.stringMatching(/^draft:[a-f0-9]+$/),
      }),
    );
  });

  it("uses a native selection once and sends only extracted text to the private request", async () => {
    const { result } = renderHook(() =>
      useChatLocalFiles("agent-1", "thread-1"),
    );
    await act(async () => {
      await result.current.select("files");
    });
    expect(result.current.scopes).toEqual([scope]);
    const answered = vi.fn();
    await act(async () => {
      await result.current.ask("总结纪要", [], answered);
    });
    expect(ask).toHaveBeenCalledWith(
      endpoint,
      "session-token",
      {
        instruction: "总结纪要",
        text: "会议决定下周一交付。",
        thread_id: "thread-1",
        attachments: [],
      },
      expect.any(AbortSignal),
      "zh",
    );
    expect(result.current.localAnswer).toBe("下周一交付。");
    expect(result.current.scopes).toEqual([]);
    await act(async () => {
      await result.current.ask("继续聊天", [], answered);
    });
    expect(native.consume).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("removes a selected file without reading it", async () => {
    const { result } = renderHook(() =>
      useChatLocalFiles("agent-1", "thread-1"),
    );
    await act(async () => {
      await result.current.select("files");
    });
    await act(async () => {
      await result.current.remove(scope.id);
    });
    expect(result.current.scopes).toEqual([]);
    await act(async () => {
      await result.current.ask("普通聊天", [], vi.fn());
    });
    expect(native.consume).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
  });

  it("drops a native file result when the user moves to another conversation", async () => {
    let selected!: (value: (typeof scope)[]) => void;
    native.select.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          selected = resolve;
        }),
    );
    const { result, rerender } = renderHook(
      ({ threadId }) => useChatLocalFiles("agent-1", threadId),
      { initialProps: { threadId: "first" } },
    );
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.select("files");
    });
    rerender({ threadId: "second" });
    await act(async () => {
      selected([scope]);
      await pending;
    });
    expect(result.current.scopes).toEqual([]);
    expect(result.current.busy).toBe(false);
  });

  it("keeps the new conversation selection when a previous removal fails", async () => {
    let rejectRemoval!: (cause: Error) => void;
    native.remove.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectRemoval = reject;
        }),
    );
    const { result, rerender } = renderHook(
      ({ threadId }) => useChatLocalFiles("agent-1", threadId),
      { initialProps: { threadId: "first" } },
    );
    await act(async () => {
      await result.current.select("files");
    });
    let removing!: Promise<void>;
    act(() => {
      removing = result.current.remove(scope.id);
    });
    rerender({ threadId: "second" });
    await act(async () => {
      await result.current.select("files");
    });
    await act(async () => {
      rejectRemoval(new Error("LOCAL_SCOPE_REVOKED"));
      await removing;
    });
    expect(result.current.scopes).toEqual([scope]);
    expect(result.current.error).toBeNull();
  });

  it.each(["cancel", "unauthorized", "offline"])(
    "discards a read result after %s",
    async (reason) => {
      let read!: (value: {
        text: string;
        sources: { name: string; path: string }[];
      }) => void;
      native.consume.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            read = resolve;
          }),
      );
      const { result } = renderHook(() =>
        useChatLocalFiles("agent-1", "first"),
      );
      await act(async () => {
        await result.current.select("files");
      });
      let pending!: Promise<void>;
      act(() => {
        pending = result.current.ask("总结", [], vi.fn());
      });
      act(() => {
        if (reason === "cancel") result.current.clear();
        else
          window.dispatchEvent(
            new Event(
              reason === "unauthorized" ? UNAUTHORIZED_EVENT : "offline",
            ),
          );
      });
      await act(async () => {
        read({ text: "private", sources: [scope] });
        await pending;
      });
      expect(ask).not.toHaveBeenCalled();
      expect(result.current.localAnswer).toBeNull();
      expect(result.current.scopes).toEqual([]);
    },
  );

  it("reports a native refusal without sending or retaining the selected range", async () => {
    native.consume.mockRejectedValueOnce(
      new Error("Error invoking remote method: Error: LOCAL_SCOPE_UNSAFE_PATH"),
    );
    const { result } = renderHook(() => useChatLocalFiles("agent-1", "first"));
    await act(async () => {
      await result.current.select("files");
    });
    await act(async () => {
      await result.current.ask("总结", [], vi.fn());
    });
    expect(ask).not.toHaveBeenCalled();
    expect(result.current.error).toBe(
      "localFiles.errors.LOCAL_SCOPE_UNSAFE_PATH",
    );
    expect(result.current.scopes).toEqual([]);
  });

  it("revokes earlier native selections when another selection fails", async () => {
    const { result } = renderHook(() => useChatLocalFiles("agent-1", "first"));
    await act(async () => {
      await result.current.select("files");
    });
    native.clear.mockClear();
    native.select.mockRejectedValueOnce(
      new Error("LOCAL_SCOPE_UNSUPPORTED_FILE"),
    );
    await act(async () => {
      await result.current.select("files");
    });
    expect(result.current.scopes).toEqual([]);
    expect(result.current.error).toBe(
      "localFiles.errors.LOCAL_SCOPE_UNSUPPORTED_FILE",
    );
    expect(native.clear).toHaveBeenCalledTimes(1);
  });
});
