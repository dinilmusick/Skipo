-- Skipo #205: canonical source definition of the static capability descriptor
-- secrecy validator. The Neon replay branch br-icy-math-aeaz1vu2 (project
-- red-mode-38205509) carried a drifted variant that denied accessToken, jwtKey
-- and credential keys and structured JWT strings, but accepted an opaque
-- credential stored under a bare "jwt" key. This additive reconciliation
-- defines the hardened validator in source so the generated SQL and the live
-- Neon schema converge: recursive denial of secret-bearing field names
-- (including bare jwt), hardened secret-string rejection, and preservation of
-- benign descriptor schemas. Never automatically applied; production rollout
-- requires the security approval gate.
BEGIN;

-- Recursive metadata validator. Objects deny any field whose normalized name
-- embeds a deny token; arrays and objects are validated depth-first; strings
-- reject credential material even under benign-looking field names.
CREATE OR REPLACE FUNCTION skipo_ecosystem.capability_metadata_value_safe(
  value jsonb,
  deny_keys text[]
) RETURNS boolean
LANGUAGE plpgsql STABLE AS $value_safe$
DECLARE
  key text;
  child jsonb;
  element jsonb;
  key_normalized text;
  value_text text;
  deny_key text;
BEGIN
  IF value IS NULL OR jsonb_typeof(value) = 'null' THEN
    RETURN true;
  END IF;
  CASE jsonb_typeof(value)
    WHEN 'object' THEN
      FOR key, child IN SELECT * FROM jsonb_each(value) LOOP
        key_normalized := lower(regexp_replace(key, '[^a-zA-Z0-9]+', '', 'g'));
        FOREACH deny_key IN ARRAY deny_keys LOOP
          IF position(deny_key IN key_normalized) > 0 THEN
            RETURN false;
          END IF;
        END LOOP;
        IF NOT skipo_ecosystem.capability_metadata_value_safe(child, deny_keys) THEN
          RETURN false;
        END IF;
      END LOOP;
      RETURN true;
    WHEN 'array' THEN
      IF jsonb_array_length(value) > 256 THEN
        RETURN false;
      END IF;
      FOR element IN SELECT * FROM jsonb_array_elements(value) LOOP
        IF NOT skipo_ecosystem.capability_metadata_value_safe(element, deny_keys) THEN
          RETURN false;
        END IF;
      END LOOP;
      RETURN true;
    WHEN 'string' THEN
      value_text := value #>> '{}';
      IF value_text ~* '^bearer[[:space:]]+'
         OR value_text ~* '^basic[[:space:]]+[A-Za-z0-9+/=]+$' THEN
        RETURN false;
      END IF;
      IF value_text ~ '^[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}$' THEN
        RETURN false;
      END IF;
      RETURN true;
    ELSE
      RETURN true;
  END CASE;
END;
$value_safe$;

-- Public entry point used by the capability revision CHECK constraint.
CREATE OR REPLACE FUNCTION skipo_ecosystem.static_capability_descriptors_safe(
  descriptors jsonb
) RETURNS boolean
LANGUAGE plpgsql STABLE AS $descriptors_safe$
DECLARE
  descriptor jsonb;
  deny_keys text[] := ARRAY[
    'jwt', 'token', 'credential', 'secret', 'password', 'passwd', 'pwd',
    'apikey', 'privatekey', 'bearer', 'authorization', 'authentication'
  ];
BEGIN
  IF descriptors IS NULL OR jsonb_typeof(descriptors) <> 'array' THEN
    RETURN false;
  END IF;
  IF jsonb_array_length(descriptors) > 256 THEN
    RETURN false;
  END IF;
  FOR descriptor IN SELECT * FROM jsonb_array_elements(descriptors) LOOP
    IF NOT skipo_ecosystem.capability_metadata_value_safe(descriptor, deny_keys) THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END;
$descriptors_safe$;

REVOKE ALL ON FUNCTION skipo_ecosystem.capability_metadata_value_safe(jsonb, text[])
  FROM PUBLIC;
REVOKE ALL ON FUNCTION skipo_ecosystem.static_capability_descriptors_safe(jsonb)
  FROM PUBLIC;

-- Enforce the validator at the insert boundary even when source-side
-- validation is bypassed. Existing offending rows, if any, make this ALTER
-- fail closed; that is intentional and requires owner review.
ALTER TABLE skipo_ecosystem.deployment_capability_revisions
  DROP CONSTRAINT IF EXISTS capability_revisions_descriptors_safe;
ALTER TABLE skipo_ecosystem.deployment_capability_revisions
  ADD CONSTRAINT capability_revisions_descriptors_safe
  CHECK (skipo_ecosystem.static_capability_descriptors_safe(descriptors));

COMMIT;
