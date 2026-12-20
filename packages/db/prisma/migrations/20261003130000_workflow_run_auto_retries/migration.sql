-- A run re-runs itself every ten minutes while its failures are transient, up
-- to a limit, rather than once (ADR 0034, amended 2026-10-03).
ALTER TABLE "workflow_run" ADD COLUMN     "autoRetries" INTEGER NOT NULL DEFAULT 0;
