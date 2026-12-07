-- +goose Up
UPDATE workflow_steps
SET label = 'Outside tree cover'
WHERE slug = 'non_forest' AND label = 'Non-forest'
  AND template_id IN (SELECT id FROM workflow_templates WHERE workspace_id IS NULL);

-- +goose Down
UPDATE workflow_steps
SET label = 'Non-forest'
WHERE slug = 'non_forest' AND label = 'Outside tree cover'
  AND template_id IN (SELECT id FROM workflow_templates WHERE workspace_id IS NULL);
