-- V12: product introduction fields (description / highlights / badge).
--
-- pay_product is the authoritative SKU catalog, and these three columns are the
-- "membership product introduction" copy: the admin console edits them, the
-- user-facing membership page renders them. They are membership-product copy
-- only — unrelated to any homepage/landing-page copy.
--
-- MySQL 8 does not support "ADD COLUMN IF NOT EXISTS", but that is unnecessary
-- here: Flyway tracks applied versions and runs each migration exactly once.
-- The NOT NULL defaults keep pre-existing seeded rows valid (applied automatically
-- to existing rows by MySQL 8).
ALTER TABLE pay_product
    ADD COLUMN description VARCHAR(500)  NOT NULL DEFAULT '',
    ADD COLUMN highlights  VARCHAR(2000) NOT NULL DEFAULT '[]',
    ADD COLUMN badge       VARCHAR(64)   NOT NULL DEFAULT '';
