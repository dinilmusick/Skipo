-- Run after normalized schema, 20261118 guardrails, E2E03 integrity,
-- 20261121_depm_route_weights and 20261128_harden_capability_descriptors_safe.
-- Proves (Skipo #205) that opaque JWT/credential material cannot enter
-- deployment_capability_revisions even under a bare "jwt" key or a benign key
-- carrying a JWT-formatted string, while benign descriptor schemas remain
-- accepted. The caller's transaction must roll back the test; standalone psql
-- also does.
BEGIN;
DO $test$
DECLARE new_app text := 'e2e05-descriptor-secrecy-20261128'; dep uuid;
BEGIN
  IF NOT skipo_ecosystem.static_capability_descriptors_safe(
    '[{"id":"read-status","version":"1","name":"Read","kind":"static",
       "metadata":{"timeoutMs":5000,"tags":["core"],"detail":{"retries":2}}}]'::jsonb) THEN
    RAISE EXCEPTION 'FAIL: benign descriptor schema was rejected';
  END IF;
  IF skipo_ecosystem.static_capability_descriptors_safe(
    '[{"id":"leak","metadata":{"jwt":"opaqueValueUsedForAuth"}}]'::jsonb) THEN
    RAISE EXCEPTION 'FAIL: bare jwt key with opaque credential accepted';
  END IF;
  IF skipo_ecosystem.static_capability_descriptors_safe(
    '[{"id":"leak","metadata":{"auth":{"inner":[{"sessionToken":"opaque"}]}}}]'::jsonb) THEN
    RAISE EXCEPTION 'FAIL: nested token key accepted';
  END IF;
  IF skipo_ecosystem.static_capability_descriptors_safe(
    '[{"id":"leak","metadata":{"jwtKey":"opaque"}}]'::jsonb) THEN
    RAISE EXCEPTION 'FAIL: jwtKey accepted';
  END IF;
  IF skipo_ecosystem.static_capability_descriptors_safe(
    '[{"id":"leak","metadata":{"accessToken":"opaque"}}]'::jsonb) THEN
    RAISE EXCEPTION 'FAIL: accessToken accepted';
  END IF;
  IF skipo_ecosystem.static_capability_descriptors_safe(
    '[{"id":"leak","metadata":{"credential":"opaque"}}]'::jsonb) THEN
    RAISE EXCEPTION 'FAIL: credential accepted';
  END IF;
  IF skipo_ecosystem.static_capability_descriptors_safe(
    '[{"id":"leak","metadata":{"api_key":"opaque"}}]'::jsonb) THEN
    RAISE EXCEPTION 'FAIL: api_key accepted';
  END IF;
  IF skipo_ecosystem.static_capability_descriptors_safe(
    '[{"id":"leak","metadata":{"note":"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.doNotTellAnyoneAboutThis"}}]'::jsonb) THEN
    RAISE EXCEPTION 'FAIL: JWT-formatted string under benign key accepted';
  END IF;
  IF skipo_ecosystem.static_capability_descriptors_safe('{"id":"not-an-array"}'::jsonb) THEN
    RAISE EXCEPTION 'FAIL: non-array descriptors accepted';
  END IF;

  INSERT INTO public."ultrst-apps"(id,app_id,name,status,ecosystem_id)
  VALUES(new_app,new_app,'Isolated test app','active','ultrst-armada');
  INSERT INTO skipo_ecosystem.deployments
    (app_id,app_url,capabilities,environment,verification_state,
     verification_proof_digest,lease_expires_at)
  VALUES(new_app,'https://neon-e2e05.invalid',ARRAY[]::text[],
     'preview','verified',repeat('e',64),clock_timestamp()+interval '1 hour')
  RETURNING deployment_id INTO dep;
  BEGIN
    INSERT INTO skipo_ecosystem.deployment_capability_revisions
      (deployment_id,revision,descriptors)
    VALUES(dep,1,
      '[{"id":"read-status","metadata":{"jwt":"opaqueValueUsedForAuth"}}]'::jsonb);
    RAISE EXCEPTION 'FAIL: insert with bare jwt credential was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO skipo_ecosystem.deployment_capability_revisions
      (deployment_id,revision,descriptors)
    VALUES(dep,1,
      '[{"id":"read-status","metadata":{"handoff":"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.doNotTellAnyoneAboutThis"}}]'::jsonb);
    RAISE EXCEPTION 'FAIL: insert with JWT string was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO skipo_ecosystem.deployment_capability_revisions
      (deployment_id,revision,descriptors)
    VALUES(dep,1,'{"id":"not-an-array"}'::jsonb);
    RAISE EXCEPTION 'FAIL: non-array descriptors insert was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO skipo_ecosystem.deployment_capability_revisions
    (deployment_id,revision,descriptors)
  VALUES(dep,1,
    '[{"id":"read-status","version":"1","name":"Read","kind":"static",
       "metadata":{"timeoutMs":5000,"detail":{"retries":2}}}]'::jsonb);
  BEGIN
    INSERT INTO skipo_ecosystem.deployment_capability_revisions
      (deployment_id,revision,descriptors)
    VALUES(dep,2,
      '[{"id":"read-status","metadata":{"secret":"opaque"}}]'::jsonb);
    RAISE EXCEPTION 'FAIL: revision 2 insert with secret key was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END;
$test$;
ROLLBACK;
