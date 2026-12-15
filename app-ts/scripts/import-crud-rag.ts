#!/usr/bin/env tsx
/**
 * 把 CRUD-RAG 的 split_merged.json 转成 rag-eval 可直接使用的语料 + 金标。
 *
 *   npx tsx scripts/import-crud-rag.ts  *     --input test/rag-eval/dataset/crud-rag/raw/split_merged.json  *     --out   test/rag-eval/dataset/crud-rag
 *
 * 输出（全部位于本地数据目录，不入库）：
 *   <out>/corpus/<docId>.md         每篇新闻一份文档（内容去重）
 *   <out>/golden.jsonl              金标：query + expected 文档/grade + 答案要点
 *   <out>/manifest.json             生成清单（任务计数、文档数、体积）
 *
 * 金标来源：
 *   - questanswer_{1,2,3}docs：questions 为 query，对应 news1..newsN 为 gold 文档（grade 3）；
 *   - event_summary：event 为 query，text 为 gold 文档，summary 作为参考答案要点。
 * 文档 id 与 rag-eval 入库口径一致：uploadUuid = stableUploadUuid("<docId>.md")。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { stableUploadUuid, toPosixPath } from "../test/rag-eval/src/ingest.js";

type Dict = Record<string, unknown>;

interface SourceDoc {
  id: string;
  title: string;
  text: string;
}

interface GoldenLine {
  id: string;
  query: string;
  expected: Array<{ uploadUuid: string; grade: number }>;
  expectedAnswerPoints: string[];
  /** 参考答案全文（生成指标用）。 */
  referenceAnswer?: string;
  /** false = 负例/应拒答；缺省 true。 */
  answerable?: boolean;
  tags: string[];
  category: string;
}

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf("--" + name);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1] as string;
  const equals = process.argv.find((value) => value.startsWith("--" + name + "="));
  if (equals) return equals.slice(name.length + 3);
  return fallback;
}

function sha1(text: string): string {
  return createHash("sha1").update(text, "utf8").digest("hex");
}

function pointList(text: string): string[] {
  const points = text
    .split(/[。！？；;]\s*/u)
    .map((item) => item.trim())
    .filter((item) => item.length >= 8);
  if (points.length === 0) return text.trim().length > 0 ? [text.trim()] : [];
  return points.slice(0, 8);
}

function main(): void {
  const input = resolve(arg("input", "test/rag-eval/dataset/crud-rag/raw/split_merged.json"));
  const out = resolve(arg("out", "test/rag-eval/dataset/crud-rag"));
  if (!existsSync(input)) throw new Error("找不到输入文件：" + input);

  const data = JSON.parse(readFileSync(input, "utf8")) as Dict;
  const corpusDir = join(out, "corpus");
  rmSync(corpusDir, { recursive: true, force: true });
  mkdirSync(corpusDir, { recursive: true });

  const docs = new Map<string, SourceDoc>();
  const register = (title: string, text: string): string => {
    const body = String(text ?? "").trim();
    if (body.length === 0) return "";
    const id = "crud-" + sha1(body).slice(0, 16);
    if (!docs.has(id)) docs.set(id, { id, title: String(title ?? "").trim(), text: body });
    return id;
  };

  const golden: GoldenLine[] = [];
  const seenCases = new Set<string>();

  const pushCase = (line: GoldenLine): void => {
    const key = line.id + "|" + line.query;
    if (seenCases.has(key)) return;
    seenCases.add(key);
    golden.push(line);
  };

  const tasks = ["questanswer_1doc", "questanswer_2docs", "questanswer_3docs"] as const;
  for (const task of tasks) {
    const items = Array.isArray(data[task]) ? (data[task] as Dict[]) : [];
    items.forEach((item, index) => {
      const query = String(item.questions ?? "").trim();
      const answers = String(item.answers ?? "").trim();
      if (query.length === 0) return;
      const docIds: string[] = [];
      for (let n = 1; n <= 3; n += 1) {
        const news = item["news" + n];
        if (typeof news !== "string" || news.trim().length === 0) continue;
        const id = register(String(item.event ?? query).slice(0, 80), news);
        if (id.length > 0 && !docIds.includes(id)) docIds.push(id);
      }
      if (docIds.length === 0) return;
      pushCase({
        id: "crud-" + task + "-" + String(index + 1).padStart(4, "0"),
        query,
        expected: docIds.map((id) => ({ uploadUuid: stableUploadUuid(id + ".md"), grade: 3 })),
        expectedAnswerPoints: pointList(answers),
        referenceAnswer: answers,
        answerable: true,
        tags: ["crud-rag", task],
        category: task,
      });
    });
  }

  const summaries = Array.isArray(data.event_summary) ? (data.event_summary as Dict[]) : [];
  summaries.forEach((item, index) => {
    const event = String(item.event ?? "").trim();
    const text = String(item.text ?? "").trim();
    if (event.length === 0 || text.length === 0) return;
    const id = register(String(item.title ?? event).slice(0, 80), text);
    const summary = String(item.summary ?? "").trim();
    pushCase({
      id: "crud-event-summary-" + String(index + 1).padStart(4, "0"),
      query: event,
      expected: [{ uploadUuid: stableUploadUuid(id + ".md"), grade: 3 }],
      expectedAnswerPoints: pointList(summary),
      referenceAnswer: summary,
      answerable: true,
      tags: ["crud-rag", "event_summary"],
      category: "event_summary",
    });
  });

  // 负例：与语料无关的问题，应拒答（生成指标用；检索指标跳过 expected=[]）
  const negativeQueries = [
    "请证明勾股定理，并给出一个数值例子。",
    "地球到月球的平均距离是多少公里？",
    "在标准大气压下水的沸点是多少摄氏度？",
    "如何制作一份不加鸡蛋的巧克力蛋糕？",
    "太阳系中体积最大的行星是哪一颗？",
    "请解释牛顿第二定律 F=ma 的含义。",
    "光合作用的基本化学方程式是什么？",
    "中国历史上第一个统一的封建王朝是哪个？",
    "请写一个 Python 函数计算斐波那契数列第 n 项。",
    "欧拉公式 e^(iπ)+1=0 为什么成立？",
    "如何用 CSS 实现一个居中的 div？",
    "请解释 HTTP 状态码 404 和 500 的区别。",
    "世界上最高的山峰是哪座，海拔多少米？",
    "请说出三种常见的可再生能源。",
    "1 英里等于多少公里？",
    "请解释什么是二分查找算法及其时间复杂度。",
    "为什么天空在白天看起来是蓝色的？",
    "请列举五种常见的编程语言及其主要用途。",
    "人体最大的器官是什么？",
    "请解释什么是通货膨胀。",
    "请写一首五言绝句，主题是春天。",
    "如何计算一个圆的面积？请给出公式。",
    "请解释 DNA 双螺旋结构的基本组成。",
    "世界上面积最大的国家是哪个？",
    "请说明 TCP 和 UDP 的主要区别。",
    "为什么金属导电而塑料不导电？",
    "请解释什么是机器学习中的过拟合。",
    "请说出中国四大发明中的任意两个。",
    "请解释相对论中的时间膨胀现象。",
    "如何用 git 撤销最近一次本地提交？",
  ];
  negativeQueries.forEach((query, index) => {
    pushCase({
      id: "crud-negative-" + String(index + 1).padStart(4, "0"),
      query,
      expected: [],
      expectedAnswerPoints: [],
      answerable: false,
      tags: ["crud-rag", "negative"],
      category: "negative",
    });
  });

  for (const doc of docs.values()) {
    const heading = doc.title.length > 0 ? "# " + doc.title + "\n\n" : "";
    writeFileSync(join(corpusDir, doc.id + ".md"), heading + doc.text + "\n", "utf8");
  }

  const goldenPath = join(out, "golden.jsonl");
  writeFileSync(goldenPath, golden.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");

  const manifest = {
    source: toPosixPath(relative(process.cwd(), input)),
    corpusDir: toPosixPath(relative(process.cwd(), corpusDir)),
    documents: docs.size,
    cases: golden.length,
    casesByTask: golden.reduce<Record<string, number>>((acc, line) => {
      acc[line.category] = (acc[line.category] ?? 0) + 1;
      return acc;
    }, {}),
    generatedAt: new Date().toISOString(),
  };
  writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  process.stdout.write(
    "[crud-rag] docs=" + manifest.documents + " cases=" + manifest.cases +
      " output=" + dirname(goldenPath) + "\n" +
      "[crud-rag] " + JSON.stringify(manifest.casesByTask) + "\n",
  );
}

main();
