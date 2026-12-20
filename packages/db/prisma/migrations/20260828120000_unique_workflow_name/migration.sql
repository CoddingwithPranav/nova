-- Workflow names become unique.
--
-- Creating three automations produced three rows called "Untitled workflow",
-- which is impossible to tell apart in the list. Uniqueness is enforced here
-- rather than only in the service, because a frontend check cannot make it
-- true and two concurrent creates can both pass one.
--
-- Existing duplicates have to be resolved before the index can exist. They are
-- numbered by age — oldest keeps the bare name — which matches what the
-- service now generates for new rows: "Untitled workflow", "Untitled workflow
-- 2", "Untitled workflow 3".
WITH ranked AS (
  SELECT
    id,
    name,
    ROW_NUMBER() OVER (PARTITION BY name ORDER BY "createdAt", id) AS position
  FROM "workflow"
)
UPDATE "workflow" AS w
SET name = ranked.name || ' ' || ranked.position
FROM ranked
WHERE w.id = ranked.id
  AND ranked.position > 1;

-- Defensive: if a generated name above collided with one that already existed
-- ("Untitled workflow 2" present as a real row), fall back to the row id,
-- which is unique by construction. Without this the index creation fails and
-- takes the whole migration with it.
WITH still_duplicated AS (
  SELECT id, name, ROW_NUMBER() OVER (PARTITION BY name ORDER BY "createdAt", id) AS position
  FROM "workflow"
)
UPDATE "workflow" AS w
SET name = still_duplicated.name || ' (' || w.id || ')'
FROM still_duplicated
WHERE w.id = still_duplicated.id
  AND still_duplicated.position > 1;

-- CreateIndex
CREATE UNIQUE INDEX "workflow_name_key" ON "workflow"("name");
