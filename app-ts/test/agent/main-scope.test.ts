import { describe, expect, it } from "vitest";

import { buildScopeLine } from "../../src/agent/main/agent.js";

describe("main agent scope line", () => {
  it("defaults to general assistant mode instead of all-cloud search scope", () => {
    const line = buildScopeLine({});
    expect(line).toContain("通用助手");
    expect(line).toContain("不要假定只能检索云盘");
    expect(line).not.toContain("检索范围");
    expect(line).not.toContain("全部云盘");
    expect(line).not.toContain("用户云盘文档");
  });

  it("describes explicit file scope as a cloud-retrieval constraint only", () => {
    const line = buildScopeLine({ uploadUuids: ["u-1", "u-2"] });
    expect(line).toContain("当前文件限定");
    expect(line).toContain("u-1");
    expect(line).toContain("其他工具不受限");
    expect(line).not.toContain("检索范围");
    expect(line).not.toContain("全部云盘");
  });
});
