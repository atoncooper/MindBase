-- V14: remaining membership quota policy (admin-editable).
--
-- V13 moved the per-tier AI Credits allowances. This migration moves the rest
-- of the membership quota surface into app_pay so the admin console is the
-- single control plane:
--   * pay_ai_quota_policy: singleton JSON with the AI quota switch, windows,
--     model prices/weights, per-operation token costs and degrade/cost policy;
--   * pay_tier_resource_quota: per-tier cloud storage and sandbox daily/standing
--     quotas (including ProMax artifact TTL/quota, previously left unset).
--
-- app-ts / app-cloud / app-sandbox load the catalog at runtime; their YAML
-- values remain only as a fail-safe fallback if the catalog is unavailable.

CREATE TABLE IF NOT EXISTS pay_ai_quota_policy (
    id TINYINT NOT NULL,
    policy_json LONGTEXT NOT NULL,
    updated_at DATETIME(6) NOT NULL,
    PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS pay_tier_resource_quota (
    tier VARCHAR(16) NOT NULL,
    cloud_storage_bytes BIGINT NOT NULL,
    sandbox_academic_run BIGINT NOT NULL,
    sandbox_concurrent BIGINT NOT NULL,
    sandbox_cpu_seconds BIGINT NOT NULL,
    sandbox_artifact_bytes BIGINT NOT NULL,
    sandbox_workspace_bytes BIGINT NOT NULL,
    sandbox_artifact_quota_bytes BIGINT NOT NULL,
    sandbox_artifact_ttl_seconds BIGINT NOT NULL,
    updated_at DATETIME(6) NOT NULL,
    PRIMARY KEY (tier)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO pay_ai_quota_policy (id, policy_json, updated_at)
VALUES (1, '{"enabled":false,"fiveHourMinutes":300,"bucketMinutes":5,"degradeAtPercent":{"free":50,"vip":80,"svip":90,"promax":95},"l1MaxOutputTokens":2048,"costSoftMicroYuan":{"free":0,"vip":0,"svip":0,"promax":0},"costGuardEnabled":false,"costGuardMicroYuan":{"free":3000000,"vip":480000000,"svip":1480000000,"promax":2480000000},"prices":{"z-ai/glm-5.3-flash":{"input":0.188,"output":6.48},"z-ai/glm-5.3":{"input":0.5,"output":12},"openai/gpt-6.1-terra":{"input":1.5,"output":20},"openai/gpt-6.1-sol":{"input":2.5,"output":30},"openai/gpt-6.1-terra-pro":{"input":5,"output":60},"anthropic/claude-sonnet-5.5":{"input":2,"output":25},"google/gemini-4-carbon":{"input":1,"output":15},"deepseek/deepseek-v4.1-flash":{"input":0.2,"output":2},"qwen/qwen3.8-max-prime":{"input":1.2,"output":18},"moonshotai/kimi-k3.1-pro":{"input":1.5,"output":20},"x-ai/grok-4.7":{"input":1.5,"output":20}},"modelWeights":{},"kindTokenCost":{"chat_images":2000,"generate":8000,"grade":3000,"ocr":1500,"board":2500,"academic_analysis":12000,"academic_validation":6000,"academic_export":2000,"academic_experiment":30000,"office_export":1500,"coding_plan":0},"externalModels":[]}', NOW(6));

INSERT IGNORE INTO pay_tier_resource_quota
    (tier, cloud_storage_bytes, sandbox_academic_run, sandbox_concurrent, sandbox_cpu_seconds,
     sandbox_artifact_bytes, sandbox_workspace_bytes, sandbox_artifact_quota_bytes,
     sandbox_artifact_ttl_seconds, updated_at)
VALUES
    ('FREE',   10737418240,   20,   1, 300,   52428800,   209715200,   209715200,   604800,   NOW(6)),
    ('VIP',    107374182400,  200,  3, 3600,  524288000,  2147483648,  2147483648,  2592000,  NOW(6)),
    ('SVIP',   1099511627776, 600,  5, 10800, 2147483648, 10737418240, 10737418240, 7776000,  NOW(6)),
    ('PROMAX', 2199023255552, 1200, 8, 21600, 4294967296, 21474836480, 21474836480, 15552000, NOW(6));
