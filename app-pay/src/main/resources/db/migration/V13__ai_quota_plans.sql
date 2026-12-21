-- V13: AI quota plan per membership tier (single source of truth).
--
-- The tier Credits allowance is membership/product policy, not app-ts config.
-- app-pay owns the schema + one-shot seed; app-admin edits rows via its
-- pay DB connection; app-ts loads GET /internal/pay/ai-quota-plans (cached).
-- Reference price is kept alongside the plans because it is the unit used to
-- turn token allowances into the display value per tier.

CREATE TABLE IF NOT EXISTS pay_ai_quota_plan (
    tier VARCHAR(16) NOT NULL,
    five_hour_tokens BIGINT NOT NULL,
    daily_tokens BIGINT NOT NULL,
    monthly_tokens BIGINT NOT NULL,
    coding_plan_daily_turns INT NOT NULL,
    updated_at DATETIME(6) NOT NULL,
    PRIMARY KEY (tier)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS pay_ai_quota_setting (
    id TINYINT NOT NULL,
    reference_price_per_mtok DECIMAL(12,4) NOT NULL,
    updated_at DATETIME(6) NOT NULL,
    PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO pay_ai_quota_plan
    (tier, five_hour_tokens, daily_tokens, monthly_tokens, coding_plan_daily_turns, updated_at)
VALUES
    ('FREE',    6000,    30000,    300000,     0,   NOW(6)),
    ('VIP',     320000,  1600000,  48000000,   100, NOW(6)),
    ('SVIP',    986667,  4933333,  148000000,  300, NOW(6)),
    ('PROMAX',  1653333, 8266667,  248000000,  600, NOW(6));

INSERT IGNORE INTO pay_ai_quota_setting (id, reference_price_per_mtok, updated_at)
VALUES (1, 10, NOW(6));

