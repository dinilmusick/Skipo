-- Run with psql -X -v ON_ERROR_STOP=1 only on an isolated Neon clone
-- after #209 and 20261121_depm_route_weights.sql. No persistent fixture writes.
BEGIN;
INSERT INTO public."ultrst-apps"(id,app_id,name,status,ecosystem_id)
VALUES ('ranked-registry-fixture','ranked-registry-fixture',
        'Disposable ranked registry fixture','active','ultrst-armada');
INSERT INTO skipo_ecosystem.deployments
(deployment_id,app_id,app_url,capabilities,environment,verification_state,
 verification_proof_digest,lease_expires_at)
VALUES
('123e4567-e89b-12d3-a456-426614178001','ranked-registry-fixture',
 'https://ranked-one.invalid',ARRAY[]::text[],'preview','verified',
 repeat('a',64),statement_timestamp()+interval '15 minutes'),
('123e4567-e89b-12d3-a456-426614178002','ranked-registry-fixture',
 'https://ranked-two.invalid',ARRAY[]::text[],'preview','verified',
 repeat('b',64),statement_timestamp()+interval '15 minutes');
INSERT INTO skipo_ecosystem.deployment_capability_revisions
(deployment_id,revision,descriptors)
VALUES
('123e4567-e89b-12d3-a456-426614178001',1,
 '[{"id":"compose.run","description":"Bound method","inputSchema":{},"outputSchema":{},"invocation":{"serviceId":"compose","operationId":"run"}}]'::jsonb),
('123e4567-e89b-12d3-a456-426614178002',1,
 '[{"id":"compose.run","description":"Bound method","inputSchema":{},"outputSchema":{},"invocation":{"serviceId":"compose","operationId":"run"}}]'::jsonb);
INSERT INTO skipo_ecosystem.deployment_route_weights
(deployment_id,score,eligible,computed_at,algorithm_version,evidence_ref)
VALUES
('123e4567-e89b-12d3-a456-426614178001',10,true,statement_timestamp(),'fixture-v1','isolated-1'),
('123e4567-e89b-12d3-a456-426614178002',90,true,statement_timestamp(),'fixture-v1','isolated-2');
DO $test$
DECLARE chosen text; n integer;
BEGIN
  SELECT d.deployment_id::text INTO chosen
  FROM skipo_ecosystem.deployments d
  JOIN skipo_ecosystem.deployment_route_weights w USING (deployment_id)
  WHERE d.app_id='ranked-registry-fixture'
    AND d.verification_state='verified' AND w.eligible=true
    AND w.computed_at > statement_timestamp()-interval '3 hours'
  ORDER BY w.score DESC,d.deployment_id ASC LIMIT 1;
  IF chosen <> '123e4567-e89b-12d3-a456-426614178002' THEN
    RAISE EXCEPTION 'highest DEPM weight was not selected';
  END IF;
  UPDATE skipo_ecosystem.deployment_route_weights
    SET computed_at=statement_timestamp()-interval '4 hours'
    WHERE deployment_id='123e4567-e89b-12d3-a456-426614178002';
  SELECT count(*) INTO n FROM skipo_ecosystem.deployment_route_weights
    WHERE eligible=true AND computed_at > statement_timestamp()-interval '3 hours'
      AND deployment_id='123e4567-e89b-12d3-a456-426614178002';
  IF n <> 0 THEN RAISE EXCEPTION 'stale DEPM weight remained eligible'; END IF;
  UPDATE skipo_ecosystem.deployments SET verification_state='revoked',
    lease_expires_at=statement_timestamp()
    WHERE deployment_id='123e4567-e89b-12d3-a456-426614178001';
  SELECT count(*) INTO n FROM skipo_ecosystem.deployments d
    JOIN skipo_ecosystem.deployment_route_weights w USING(deployment_id)
    WHERE d.app_id='ranked-registry-fixture' AND d.verification_state='verified'
      AND d.lease_expires_at > statement_timestamp() AND w.eligible
      AND w.computed_at>statement_timestamp()-interval '3 hours';
  IF n <> 0 THEN RAISE EXCEPTION 'revoked deployment remained eligible'; END IF;
END;
$test$;
ROLLBACK;
