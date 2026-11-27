-- Scrape weight per search: priority 2 is visited twice as often as priority 1.
ALTER TABLE "searches" ADD COLUMN "priority" INTEGER NOT NULL DEFAULT 1;

-- The five searches behind most of the good votes. Kept short on purpose: the
-- run still visits six searches, so every priority search slows the others down.
UPDATE "searches" SET "priority" = 2 WHERE "name" IN (
  'Table basse vintage', 'Table d''appoint', 'Hollywood Regency', 'Table basse laiton', 'Tables gigognes'
);
