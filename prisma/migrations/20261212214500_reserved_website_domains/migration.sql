-- Phase F: additive guard for all writers of public website sync records.
-- No data backfill, no deletion, no mutation of existing school/account IDs.
BEGIN;

CREATE FUNCTION eleeveon_school_slug_allowed(value text)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(lower(btrim(value)) ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'
    AND lower(btrim(value)) NOT IN ('www', 'api', 'schools', 'learn', 'downloads', 'account', 'accounts', 'hub', 'studio', 'engine', 'worlds', 'zevotu', 'earth', 'rewire', 'websites', 'products', 'applications', 'developers', 'docs', 'support', 'status', 'admin', 'auth', 'mail', 'smtp', 'imap', 'pop', 'ftp', 'cdn', 'assets', 'static', 'media', 'services', 'billing', 'shop', 'store', 'releases', 'updates', 'dashboard', 'login', 'about', 'contact'), false);
$$;

-- Returns a reason only when a record attempts to claim a protected/invalid name.
CREATE FUNCTION eleeveon_website_domain_issue(table_name text, p jsonb)
RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  host text := regexp_replace(lower(btrim(COALESCE(p->>'hostname', ''))), '[.]+$', '');
  kind text := lower(btrim(COALESCE(p->>'domainType', '')));
  slug text;
BEGIN
  IF table_name = 'websiteSettings' THEN
    IF NOT eleeveon_school_slug_allowed(p->>'eleeveonSlug') THEN
      RETURN 'Invalid or reserved Eleeveon school subdomain. Choose another name.';
    END IF;
  ELSIF table_name = 'websiteDomains' THEN
    IF host !~ '^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$' OR host LIKE '%..%' THEN
      RETURN 'Enter a hostname without a scheme, path or port.';
    ELSIF host = 'eleeveon.com' THEN
      RETURN 'The Eleeveon root domain is reserved.';
    ELSIF right(host, length('.eleeveon.com')) = '.eleeveon.com' THEN
      slug := left(host, length(host) - length('.eleeveon.com'));
      IF kind <> 'eleeveon_subdomain' OR NOT eleeveon_school_slug_allowed(slug) THEN
        RETURN 'Reserved or invalid Eleeveon address. Use a valid school subdomain; custom domains must be external.';
      END IF;
    ELSIF kind = 'eleeveon_subdomain' THEN
      RETURN 'An Eleeveon subdomain must be under eleeveon.com.';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION eleeveon_guard_school_website_domains()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  issue text;
BEGIN
  IF NEW."tableName" NOT IN ('websiteSettings', 'websiteDomains') THEN
    RETURN NEW;
  END IF;
  -- Deletion/retirement must always remain possible.
  IF NEW."isDeleted" OR NEW.payload->'isDeleted' = 'true'::jsonb
    OR NEW.payload->'active' = 'false'::jsonb THEN
    RETURN NEW;
  END IF;
  issue := eleeveon_website_domain_issue(NEW."tableName", NEW.payload);
  IF issue IS NULL THEN RETURN NEW; END IF;

  -- Preserve existing legacy records on unrelated updates, but never allow
  -- changing the protected identity, reactivation or status promotion.
  IF TG_OP = 'UPDATE' THEN
    IF OLD."tableName" = NEW."tableName"
      AND OLD."accountId" = NEW."accountId"
      AND OLD."localId" IS NOT DISTINCT FROM NEW."localId"
      AND NOT OLD."isDeleted"
      AND OLD.payload->'isDeleted' IS DISTINCT FROM 'true'::jsonb
      AND OLD.payload->'active' IS DISTINCT FROM 'false'::jsonb
      AND OLD.payload->>'id' IS NOT DISTINCT FROM NEW.payload->>'id'
      AND OLD.payload->>'schoolId' IS NOT DISTINCT FROM NEW.payload->>'schoolId'
      AND OLD.payload->>'branchId' IS NOT DISTINCT FROM NEW.payload->>'branchId'
      AND OLD.payload->>'websiteSettingId' IS NOT DISTINCT FROM NEW.payload->>'websiteSettingId'
      AND OLD.payload->>'eleeveonSlug' IS NOT DISTINCT FROM NEW.payload->>'eleeveonSlug'
      AND OLD.payload->>'hostname' IS NOT DISTINCT FROM NEW.payload->>'hostname'
      AND OLD.payload->>'domainType' IS NOT DISTINCT FROM NEW.payload->>'domainType'
      AND (OLD.payload->>'status' IS NOT DISTINCT FROM NEW.payload->>'status'
        OR NEW.payload->>'status' IN ('draft', 'unpublished', 'archived', 'inactive'))
    THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = issue,
    CONSTRAINT = 'eleeveon_school_website_domain_guard';
END;
$$;

CREATE TRIGGER eleeveon_school_website_domain_guard
BEFORE INSERT OR UPDATE ON "SyncRecord"
FOR EACH ROW EXECUTE FUNCTION eleeveon_guard_school_website_domains();
COMMIT;
