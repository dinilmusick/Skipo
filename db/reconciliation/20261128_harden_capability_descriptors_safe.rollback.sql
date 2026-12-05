-- Rollback of 20261128_harden_capability_descriptors_safe.sql (Skipo #205).
ALTER TABLE skipo_ecosystem.deployment_capability_revisions
  DROP CONSTRAINT IF EXISTS capability_revisions_descriptors_safe;
DROP FUNCTION IF EXISTS skipo_ecosystem.static_capability_descriptors_safe(jsonb);
DROP FUNCTION IF EXISTS skipo_ecosystem.capability_metadata_value_safe(jsonb, text[]);
