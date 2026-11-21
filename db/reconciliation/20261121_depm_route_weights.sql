-- Skipo registry additive route-weight contract. Apply ONLY on an approved
-- isolated Neon branch after the #209 normalized schema and security gates.
-- DEPM alone computes scores; lookup never recalculates them.
BEGIN;
CREATE TABLE IF NOT EXISTS skipo_ecosystem.deployment_route_weights (
  deployment_id uuid PRIMARY KEY REFERENCES skipo_ecosystem.deployments(deployment_id)
    ON DELETE RESTRICT,
  score numeric(12,4) NOT NULL CHECK (score >= 0 AND score <= 1000000),
  eligible boolean NOT NULL,
  computed_at timestamptz NOT NULL,
  algorithm_version text NOT NULL CHECK (length(btrim(algorithm_version)) BETWEEN 1 AND 128),
  evidence_ref text NOT NULL CHECK (length(btrim(evidence_ref)) BETWEEN 1 AND 256)
);
REVOKE ALL ON skipo_ecosystem.deployment_route_weights FROM PUBLIC;
ALTER TABLE skipo_ecosystem.deployment_route_weights ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS deployment_route_weights_eligibility
  ON skipo_ecosystem.deployment_route_weights
  (eligible, score DESC, deployment_id)
  WHERE eligible = true;
COMMENT ON TABLE skipo_ecosystem.deployment_route_weights IS
  'Control-plane DEPM computed weights. No app-origin SQL writes. The registry independently checks active app, current immutable capability snapshot, proof, revocation, lease, freshness, environment, Luth user and workspace grants.';
COMMIT;
