#!/usr/bin/env node
/**
 * agent-eval fixture seeder / preflight.
 *
 * The eval compose starts the services but intentionally seeds no user data.
 * Without fixtures the retrieval/note/board tasks are unmeasurable: every
 * vector_search returns "no documents" and list_notes/list_boards return empty
 * lists, which the report would otherwise count as agent failures.
 *
 * This script (local/CI-manual only, never part of the service):
 *   0. ensures the eval user exists in MySQL (notes has an FK to users) and
 *      clears the eval uid's long-term memory (memory is uid-scoped, not
 *      session-scoped; otherwise the save_memory task is skipped on reruns);
 *   1. writes three deterministic RAG documents for uid 990001 into the
 *      eval PostgreSQL cloud_drive_chunks table (embeddings via ai-gateway);
 *   2. creates one seed note and one seed mind-map through content-gw
 *      (the APISIX stand-in that injects X-Internal-Key);
 *   3. verifies RAG search + note/board list.
 *
 * Usage (eval stack running with --profile app):
 *   node test/agent-eval/scripts/seed-eval.mjs
 *   node test/agent-eval/scripts/seed-eval.mjs --check   # verify only
 *
 * Env overrides: AGENT_EVAL_APP_TS, AGENT_EVAL_AI_GATEWAY,
 * AGENT_EVAL_CONTENT_GW, AGENT_EVAL_UID, AGENT_EVAL_INTERNAL_KEY,
 * AGENT_EVAL_EMBEDDING_MODEL, AGENT_EVAL_PG_USER, AGENT_EVAL_PG_DB,
 * AGENT_EVAL_MYSQL_USER, AGENT_EVAL_MYSQL_PASSWORD, AGENT_EVAL_MYSQL_DB,
 * AGENT_EVAL_MONGO_USER, AGENT_EVAL_MONGO_PASSWORD, AGENT_EVAL_MONGO_DB.
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const composePath = join(here, "..", "docker-compose.yml");
const APP_TS = (process.env.AGENT_EVAL_APP_TS || "http://127.0.0.1:18000").replace(/\/+$/, "");
const AI_GATEWAY = (process.env.AGENT_EVAL_AI_GATEWAY || "http://127.0.0.1:18080").replace(/\/+$/, "");
const CONTENT_GW = (process.env.AGENT_EVAL_CONTENT_GW || "http://127.0.0.1:18019").replace(/\/+$/, "");
const UID = process.env.AGENT_EVAL_UID || "990001";
const INTERNAL_KEY = process.env.AGENT_EVAL_INTERNAL_KEY || "eval-internal-key";
const EMBEDDING_MODEL = process.env.AGENT_EVAL_EMBEDDING_MODEL || "bge-m3";
const EMBEDDING_DIMENSION = Number(process.env.AGENT_EVAL_EMBEDDING_DIMENSION || 1024);
const PG_USER = process.env.AGENT_EVAL_PG_USER || "mindbase";
const PG_DB = process.env.AGENT_EVAL_PG_DB || "mind_base_ts";
const MYSQL_USER = process.env.AGENT_EVAL_MYSQL_USER || "sandbox";
const MYSQL_PASSWORD = process.env.AGENT_EVAL_MYSQL_PASSWORD || "eval-db-pass";
const MYSQL_DB = process.env.AGENT_EVAL_MYSQL_DB || "mind_base";
const MONGO_USER = process.env.AGENT_EVAL_MONGO_USER || "admin";
const MONGO_PASSWORD = process.env.AGENT_EVAL_MONGO_PASSWORD || "eval-mongo-pass";
const MONGO_DB = process.env.AGENT_EVAL_MONGO_DB || "mind_base_ts";
const UID_NUMBER = Number(UID);
const CHECK_ONLY = process.argv.includes("--check");

const DOCS = [
  {
    id: "chunking",
    title: "RAG 分块策略",
    text:
      "RAG 分块策略要点：优先按标题层级与语义边界切分，避免把一个小节切断；" +
      "每块建议 500–1000 字符（约 200–500 token），块间保留 10%–20% 重叠；" +
      "过碎会丢失上下文，过大则检索噪声增加、上下文窗口被少数文档占满；" +
      "表格和代码块应尽量保持完整，并记录章节路径作为元数据。",
  },
  {
    id: "eval",
    title: "RAG 评测方法与指标",
    text:
      "RAG 评测分检索与生成两层：检索看 Recall@k、MRR、nDCG、命中率；" +
      "生成看 Faithfulness、Answer Relevance、Context Precision/Recall，可用 RAGAS 类指标；" +
      "端到端用人工评测、A/B 与失败归因（检索错、上下文缺、生成错）；" +
      "评测集应覆盖单跳、多跳、否定与拒答场景，并记录延迟与 token 成本。",
  },
  {
    id: "metrics",
    title: "RAG 评测指标数据",
    text:
      "RAG 评测指标数据（示例）：系统 A Precision 0.82、Recall 0.76、F1 0.79、p95 延迟 1.8s；" +
      "系统 B Precision 0.74、Recall 0.81、F1 0.77、p95 延迟 1.2s；" +
      "系统 C Precision 0.69、Recall 0.71、F1 0.70、p95 延迟 0.9s。" +
      "对比时需同时看检索质量与延迟成本，不能只看单一 F1。",
  },
];

function fail(message) {
  console.error("[agent-eval seed] " + message);
  process.exit(1);
}

async function jsonFetch(url, options) {
  let res;
  try {
    res = await fetch(url, options);
  } catch (err) {
    throw new Error("请求失败 " + url + "：" + (err instanceof Error ? err.message : String(err)));
  }
  const text = await res.text();
  let body;
  try {
    body = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    throw new Error("HTTP " + res.status + " " + url + "：" + (typeof body === "string" ? body.slice(0, 300) : JSON.stringify(body).slice(0, 300)));
  }
  return body;
}

async function embed(texts) {
  const body = await jsonFetch(AI_GATEWAY + "/v1/embeddings", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer eval-proxy" },
    body: JSON.stringify({ model: EMBEDDING_MODEL, input: texts }),
  });
  const rows = body && Array.isArray(body.data) ? body.data : [];
  if (rows.length !== texts.length) {
    throw new Error("embedding 返回条数不符：期望 " + texts.length + "，实际 " + rows.length);
  }
  return rows.map((row, index) => {
    const vector = row.embedding;
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSION) {
      throw new Error("embedding 维度不符（doc " + index + "）：期望 " + EMBEDDING_DIMENSION + "，实际 " + (Array.isArray(vector) ? vector.length : typeof vector));
    }
    return vector;
  });
}

function sqlText(value) {
  return "$seed$" + String(value).replaceAll("$seed$", "$seed_$") + "$seed$";
}

function sqlVector(vector) {
  return "'[" + vector.join(",") + "]'::vector";
}

function runPsql(sql) {
  const result = spawnSync(
    "docker",
    ["compose", "-f", composePath, "--profile", "app", "exec", "-T", "postgres", "psql", "-U", PG_USER, "-d", PG_DB, "-v", "ON_ERROR_STOP=1"],
    { input: sql, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  if (result.error) throw new Error("无法执行 docker compose exec postgres psql：" + result.error.message);
  if (result.status !== 0) {
    throw new Error("psql 失败：" + (result.stderr || result.stdout || "unknown error").trim().slice(0, 800));
  }
  return result.stdout || "";
}

function runMysql(sql) {
  const result = spawnSync(
    "docker",
    ["compose", "-f", composePath, "--profile", "app", "exec", "-T", "mysql", "mysql", "-u" + MYSQL_USER, "-p" + MYSQL_PASSWORD, MYSQL_DB, "-e", sql],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  if (result.error) throw new Error("无法执行 docker compose exec mysql：" + result.error.message);
  if (result.status !== 0) {
    throw new Error("mysql 失败：" + (result.stderr || result.stdout || "unknown error").trim().slice(0, 800));
  }
  return result.stdout || "";
}

/** notes.uid has an FK to users.uid; a clean eval DB has no rows. */
function ensureEvalUser() {
  if (!Number.isInteger(UID_NUMBER) || UID_NUMBER <= 0) {
    throw new Error("AGENT_EVAL_UID 必须是正整数：" + UID);
  }
  runMysql(
    "INSERT INTO users (uid, status, created_at, updated_at, email, email_verified, phone_verified) VALUES (" +
      UID_NUMBER + ", 'active', NOW(), NOW(), 'agent-eval-" + UID_NUMBER + "@example.invalid', 1, 1) " +
      "ON DUPLICATE KEY UPDATE status='active';",
  );
  console.log("[agent-eval seed] user：已确保存在 uid=" + UID_NUMBER);
}

function verifyEvalUser() {
  const out = runMysql("SELECT COUNT(*) AS n FROM users WHERE uid=" + UID_NUMBER + ";");
  if (!/\b1\b/.test(out)) {
    throw new Error("eval user 不存在（uid=" + UID_NUMBER + "）；先运行 npm run eval:agent:seed");
  }
  console.log("[agent-eval seed] user 验证：uid=" + UID_NUMBER + " 存在");
}

function runMongosh(js) {
  const result = spawnSync(
    "docker",
    ["compose", "-f", composePath, "--profile", "app", "exec", "-T", "mongo", "mongosh", "--quiet", "-u", MONGO_USER, "-p", MONGO_PASSWORD, "--authenticationDatabase", "admin", MONGO_DB, "--eval", js],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  if (result.error) throw new Error("无法执行 docker compose exec mongo：" + result.error.message);
  if (result.status !== 0) {
    throw new Error("mongosh 失败：" + (result.stderr || result.stdout || "unknown error").trim().slice(0, 800));
  }
  return result.stdout || "";
}

/** Long-term memory is uid-scoped; clear it so save_memory is exercised on every run. */
function resetMemory() {
  runMongosh('db.memory_entries.deleteMany({ uid: "' + UID_NUMBER + '" })');
  console.log("[agent-eval seed] memory：已清理 uid=" + UID_NUMBER);
}

async function seedRag() {
  const vectors = await embed(DOCS.map((doc) => doc.text));
  const rows = DOCS.map((doc, index) => ({
    uploadUuid: "agent-eval-seed-" + doc.id,
    chunkId: "agent-eval-seed-" + doc.id + "-0",
    title: doc.title,
    text: doc.text,
    vector: vectors[index],
  }));
  const sql = [
    "BEGIN;",
    "DELETE FROM cloud_drive_chunks WHERE upload_uuid LIKE 'agent-eval-seed-%';",
    ...rows.map(
      (row) =>
        "INSERT INTO cloud_drive_chunks (uid, upload_uuid, chunk_id, chunk_index, title, source, section_title, content_type, source_type, text, embedding) VALUES (" +
        UID + ", " + sqlText(row.uploadUuid) + ", " + sqlText(row.chunkId) + ", 0, " + sqlText(row.title) +
        ", '', '', 'content', 'document', " + sqlText(row.text) + ", " + sqlVector(row.vector) + ");",
    ),
    "COMMIT;",
    "",
  ].join("\n");
  runPsql(sql);
  console.log("[agent-eval seed] RAG：写入 " + rows.length + " 篇文档（uid=" + UID + "）");
}

async function verifyRag() {
  const body = await jsonFetch(APP_TS + "/internal/rag/search", {
    method: "POST",
    headers: { "content-type": "application/json", apikey: INTERNAL_KEY },
    body: JSON.stringify({ uid: UID, query: "RAG 分块策略", limit: 3 }),
  });
  const hits = body && Array.isArray(body.hits) ? body.hits : [];
  if (hits.length === 0) throw new Error("RAG 检索验证失败：0 hits（检查是否已灌入 agent-eval-seed-* 文档）");
  console.log("[agent-eval seed] RAG 检索验证：hits=" + hits.length);
}

async function listNotes() {
  return jsonFetch(CONTENT_GW + "/internal/note/notes?page=1&page_size=20", {
    headers: { "X-Uid": UID, "X-Request-Id": "agent-eval-seed" },
  });
}

function noteItems(body) {
  if (Array.isArray(body)) return body;
  return body && Array.isArray(body.items) ? body.items : [];
}

async function seedNote() {
  const items = noteItems(await listNotes());
  if (items.some((item) => typeof item.title === "string" && item.title.startsWith("[seed] RAG 分块策略笔记"))) {
    console.log("[agent-eval seed] note：已存在，跳过");
    return;
  }
  await jsonFetch(CONTENT_GW + "/internal/note/notes", {
    method: "POST",
    headers: { "content-type": "application/json", "X-Uid": UID, "X-Request-Id": "agent-eval-seed" },
    body: JSON.stringify({
      title: "[seed] RAG 分块策略笔记",
      target_type: "conversation",
      target_id: "agent-eval-seed",
      content_md: "# RAG 分块策略\n\n- 按标题层级切分\n- 500–1000 字符/块\n- 10%–20% overlap\n- 过碎丢上下文，过大增噪声\n",
    }),
  });
  console.log("[agent-eval seed] note：已创建");
}

async function listBoards() {
  return jsonFetch(CONTENT_GW + "/internal/board/boards?kind=mindmap&page=1&page_size=20", {
    headers: { "X-Uid": UID, "X-Request-Id": "agent-eval-seed" },
  });
}

async function seedBoard() {
  const existing = await listBoards();
  const items = existing && Array.isArray(existing.items) ? existing.items : [];
  // 每次重置种子 board：board-update 任务要求补一个固定节点，旧 board 已有该节点会让模型反问。
  for (const item of items) {
    if (typeof item.title === "string" && item.title.startsWith("[seed] RAG 知识结构") && typeof item.uuid === "string") {
      await jsonFetch(CONTENT_GW + "/internal/board/boards/" + item.uuid, {
        method: "DELETE",
        headers: { "X-Uid": UID, "X-Request-Id": "agent-eval-seed" },
      });
    }
  }
  await jsonFetch(CONTENT_GW + "/internal/board/boards", {
    method: "POST",
    headers: { "content-type": "application/json", "X-Uid": UID, "X-Request-Id": "agent-eval-seed" },
    body: JSON.stringify({
      title: "[seed] RAG 知识结构",
      kind: "mindmap",
      content: {
        data: { text: "RAG 知识结构" },
        children: [
          { data: { text: "索引" }, children: [{ data: { text: "解析与切分" } }, { data: { text: "向量化" } }] },
          { data: { text: "检索" }, children: [{ data: { text: "混合召回" } }, { data: { text: "重排" } }] },
          { data: { text: "生成" }, children: [{ data: { text: "上下文组装" } }, { data: { text: "引用与拒答" } }] },
        ],
      },
    }),
  });
  console.log("[agent-eval seed] board：已重置");
}

async function verifyUserData() {
  const notes = noteItems(await listNotes());
  if (notes.length === 0) throw new Error("note 验证失败：list_notes 为空（检查 content-gw 与 X-Internal-Key）");
  const boards = await listBoards();
  const boardItems = boards && Array.isArray(boards.items) ? boards.items : [];
  if (boardItems.length === 0) throw new Error("board 验证失败：list_boards 为空（检查 content-gw 与 X-Internal-Key）");
  console.log("[agent-eval seed] note/board 验证：notes=" + notes.length + " boards=" + boardItems.length);
}

async function assertHealth() {
  try {
    await jsonFetch(APP_TS + "/health", { method: "GET" });
  } catch (err) {
    throw new Error("app-ts 未就绪（先在 test/agent-eval 执行 docker compose --profile app up -d）：" + (err instanceof Error ? err.message : String(err)));
  }
  try {
    await jsonFetch(CONTENT_GW + "/health", { method: "GET" });
  } catch (err) {
    throw new Error("content-gw 未就绪（检查 compose 的 content-gw 服务与 18019 端口）：" + (err instanceof Error ? err.message : String(err)));
  }
}

async function main() {
  console.log("[agent-eval seed] app-ts=" + APP_TS + " ai-gateway=" + AI_GATEWAY + " content-gw=" + CONTENT_GW + " uid=" + UID);
  await assertHealth();
  if (CHECK_ONLY) {
    await verifyEvalUser();
    await verifyRag();
    await verifyUserData();
    console.log("[agent-eval seed] check 完成");
    return;
  }
  await ensureEvalUser();
  await resetMemory();
  await seedRag();
  await seedNote();
  await seedBoard();
  await verifyRag();
  await verifyUserData();
  console.log("[agent-eval seed] 完成");
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
