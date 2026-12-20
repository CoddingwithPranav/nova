-- AlterTable
ALTER TABLE "account_metric_snapshot" ADD COLUMN     "estimatedRevenueMicros" BIGINT,
ADD COLUMN     "grossRevenueMicros" BIGINT,
ADD COLUMN     "monetized" BOOLEAN,
ADD COLUMN     "revenueWindowDays" INTEGER;
