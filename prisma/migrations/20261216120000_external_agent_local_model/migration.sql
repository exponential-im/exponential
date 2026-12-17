-- The model that local runs pass to the CLI as `--model` (ADR-0091, ticket #1099).
-- NULL means no override: the CLI uses its own default.
ALTER TABLE "ExternalAgent" ADD COLUMN "localModel" TEXT;
