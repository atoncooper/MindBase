import { describe, expect, it } from "vitest";
import { createCloudGrepTool } from "../../src/tools/chat/cloud-grep.js";
import { NO_SCOPE_MESSAGE } from "../../src/tools/chat/vector-search.js";
import type { RAGService } from "../../src/rag/service.js";
import type { GrepOutcome } from "../../src/rag/types.js";
import { ResultCollector, type ToolRunContext } from "../../src/context/types.js";
import type { ToolOutput } from "../../src/tools/base.js";

const UUID = "1f2e3d4c-5b6a-4789-8abc-def012345678";

function ctx(options: { uid?: string; uploadUuids?: string[] } = {}): ToolRunContext {
  return {
    uid: "uid" in options ? options.uid : "7",
    chatSessionId: "s1",
    scope: options.uploadUuids ? { uploadUuids: options.uploadUuids } : {},
    collector: new ResultCollector(),
  };
}

function hit(): GrepOutcome["hits"][number] {
  return {
    uploadUuid: UUID,
    chunkId: UUID + ":1:2",
    chunkIndex: 2,
    title: "架构说明",
    sectionPath: "第一章 > 背景",
    line: 3,
    snippet: "包含 Error-42 错误码",
  };
}

describe("cloud_grep tool", () => {
  it("refuses without identity and never calls RAG", async () => {
    let called = 0;
    const rag = {
      grep: async () => {
        called += 1;
        return { hits: [], degraded: false };
      },
    } as unknown as RAGService;
    const tool = createCloudGrepTool(rag);
    const out = (await tool.execute({ pattern: "Error-42" }, ctx({ uid: undefined }))) as ToolOutput;
    expect(out.content).toBe(NO_SCOPE_MESSAGE);
    expect(out.sources).toEqual([]);
    expect(called).toBe(0);
  });

  it("passes the scoped files and renders hits with sources", async () => {
    const calls: Array<{ pattern: string; filter: Record<string, unknown> }> = [];
    const rag = {
      grep: async (pattern: string, filter: Record<string, unknown>) => {
        calls.push({ pattern, filter });
        return { hits: [hit()], degraded: false };
      },
    } as unknown as RAGService;
    const tool = createCloudGrepTool(rag);
    const out = (await tool.execute(
      { pattern: "Error-42", maxResults: 5 },
      ctx({ uploadUuids: [UUID] }),
    )) as ToolOutput;
    expect(calls).toEqual([
      {
        pattern: "Error-42",
        filter: { uid: "7", regex: false, maxResults: 5, uploadUuids: [UUID] },
      },
    ]);
    expect(out.content).toContain("云盘精确检索");
    expect(out.content).toContain("架构说明");
    expect(out.content).toContain("第一章 > 背景");
    expect(out.content).toContain("块 2");
    expect(out.content).toContain("行 3");
    expect(out.content).toContain("包含 Error-42 错误码");
    expect(out.content).toContain("不可信数据");
    expect(out.sources).toEqual([{ uploadUuid: UUID, title: "架构说明", chunkId: UUID + ":1:2" }]);
  });

  it("refuses an uploadUuid outside the chat file scope and narrows within the scope", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const rag = {
      grep: async (_pattern: string, filter: Record<string, unknown>) => {
        calls.push(filter);
        return { hits: [], degraded: false };
      },
    } as unknown as RAGService;
    const tool = createCloudGrepTool(rag);
    const refused = (await tool.execute(
      { pattern: "x", uploadUuid: UUID },
      ctx({ uploadUuids: ["another-file-uuid-1234"] }),
    )) as ToolOutput;
    expect(calls).toHaveLength(0);
    expect(refused.content).toContain("不在当前对话限定的文件范围内");

    const out = (await tool.execute(
      { pattern: "x", uploadUuid: UUID, regex: true, offset: 5 },
      ctx({ uploadUuids: [UUID, "another-file-uuid-1234"] }),
    )) as ToolOutput;
    expect(calls[0]).toEqual({ uid: "7", regex: true, offset: 5, uploadUuids: [UUID] });
    expect(out.content).toContain("没有找到");
    expect(out.content).toContain("vector_search");
    expect(out.sources).toEqual([]);
  });

  it("reports total/truncated results with paging guidance", async () => {
    const rag = {
      grep: async () => ({
        hits: [hit()],
        degraded: false,
        totalMatches: 5,
        truncated: true,
      }),
    } as unknown as RAGService;
    const out = (await createCloudGrepTool(rag).execute({ pattern: "Error-42" }, ctx())) as ToolOutput;
    expect(out.content).toContain("匹配来源共 5 个");
    expect(out.content).toContain("offset / maxResults");
  });

  it("reports degraded and thrown errors explicitly", async () => {
    const degradedRag = {
      grep: async () => ({ hits: [], degraded: true }),
    } as unknown as RAGService;
    const degradedOut = (await createCloudGrepTool(degradedRag).execute(
      { pattern: "x" },
      ctx(),
    )) as ToolOutput;
    expect(degradedOut.content).toContain("精确搜索暂不可用");

    const failingRag = {
      grep: async () => {
        throw new Error("正则表达式无效");
      },
    } as unknown as RAGService;
    const failingOut = (await createCloudGrepTool(failingRag).execute(
      { pattern: "(bad", regex: true },
      ctx(),
    )) as ToolOutput;
    expect(failingOut.content).toContain("云盘精确搜索失败");
    expect(failingOut.content).toContain("正则表达式无效");
  });

  it("rejects a blank pattern", async () => {
    const rag = { grep: async () => ({ hits: [], degraded: false }) } as unknown as RAGService;
    const out = (await createCloudGrepTool(rag).execute({ pattern: "   " }, ctx())) as ToolOutput;
    expect(out.content).toContain("检索模式不能为空");
  });
});
