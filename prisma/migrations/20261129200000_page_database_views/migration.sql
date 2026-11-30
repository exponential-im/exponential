-- Named views (ADR-0089 §1): a database's single saved view becomes the
-- first element of a views array, named "Table", with a fresh id.
ALTER TABLE "PageDatabase" ADD COLUMN "views" JSONB;

UPDATE "PageDatabase"
SET "views" = jsonb_build_array(
  COALESCE("view", '{}'::jsonb)
    || jsonb_build_object(
      'id', substr(md5(random()::text || "id"), 1, 12),
      'name', 'Table',
      'layout', 'table'
    )
);

ALTER TABLE "PageDatabase" ALTER COLUMN "views" SET NOT NULL;
ALTER TABLE "PageDatabase" DROP COLUMN "view";
