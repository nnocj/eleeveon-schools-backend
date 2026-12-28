// A catalog-only check works before the Phase 16 tables exist. No DDL is executed here.
import type {Prisma} from "@prisma/client";

export const WORKSPACE_LIMIT=5000;
export type CatalogRow={tableName:string;present:boolean;columns:string[];primaryKey:boolean;indexes:string[];rls:boolean;publicAccess:boolean;apiAccess:boolean;backendAccess:boolean};
export type ReadinessCheck={key:string;label:string;status:"ready"|"blocked"|"warning";detail:string};
export type ReadinessCapacity={active:number;archived:number;reviews:number;auditRows:number;limit:number};
export async function readinessCatalog(db:Pick<Prisma.TransactionClient,"$queryRaw">):Promise<CatalogRow[]>{
 return db.$queryRaw<CatalogRow[]>`
 WITH expected_tables(name) AS (VALUES ('PlatformOperationsRecord'),('PlatformOperationsAudit')),
 expected_columns(t,n,typ,required) AS (VALUES
  ('PlatformOperationsRecord','id','text',true),
  ('PlatformOperationsRecord','accountId','text',true),('PlatformOperationsRecord','kind','text',true),
  ('PlatformOperationsRecord','departmentId','text',false),('PlatformOperationsRecord','teamId','text',false),
  ('PlatformOperationsRecord','assigneeId','text',false),('PlatformOperationsRecord','schoolRecordId','text',false),
  ('PlatformOperationsRecord','ownerUserId','text',true),('PlatformOperationsRecord','data','jsonb',true),
  ('PlatformOperationsRecord','version','integer',true),('PlatformOperationsRecord','isDeleted','boolean',true),
  ('PlatformOperationsRecord','createdAt','timestamp without time zone',true),('PlatformOperationsRecord','updatedAt','timestamp without time zone',true),
  ('PlatformOperationsAudit','id','text',true),('PlatformOperationsAudit','accountId','text',true),
  ('PlatformOperationsAudit','recordId','text',true),('PlatformOperationsAudit','kind','text',true),
  ('PlatformOperationsAudit','actorUserId','text',true),('PlatformOperationsAudit','action','text',true),
  ('PlatformOperationsAudit','version','integer',true),('PlatformOperationsAudit','teamId','text',false),
  ('PlatformOperationsAudit','createdAt','timestamp without time zone',true)
 ),
 expected_indexes(t,n) AS (VALUES
  ('PlatformOperationsRecord','PlatformOperationsRecord_accountId_kind_isDeleted_idx'),
  ('PlatformOperationsRecord','PlatformOperationsRecord_accountId_teamId_idx'),
  ('PlatformOperationsRecord','PlatformOperationsRecord_accountId_assigneeId_idx'),
  ('PlatformOperationsRecord','PlatformOperationsRecord_accountId_schoolRecordId_idx'),
  ('PlatformOperationsRecord','PlatformOperationsRecord_review_page_idx'),
  ('PlatformOperationsAudit','PlatformOperationsAudit_accountId_createdAt_idx'),
  ('PlatformOperationsAudit','PlatformOperationsAudit_accountId_recordId_idx')
 )
 SELECT e.name AS "tableName", (c.oid IS NOT NULL) AS present,
 ARRAY(SELECT ec.n FROM expected_columns ec WHERE ec.t=e.name AND NOT EXISTS (
  SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid=c.oid AND a.attname=ec.n
  AND a.attnum>0 AND NOT a.attisdropped AND a.atttypid::regtype::text=ec.typ AND a.attnotnull=ec.required
 ) ORDER BY ec.n) AS columns,
 EXISTS(SELECT 1 FROM pg_catalog.pg_index ix JOIN pg_catalog.pg_attribute a ON a.attrelid=ix.indrelid AND a.attname='id'
 WHERE ix.indrelid=c.oid AND ix.indisprimary AND ix.indisvalid AND ix.indnkeyatts=1 AND ix.indkey[0]=a.attnum) AS "primaryKey",
 ARRAY(SELECT ei.n FROM expected_indexes ei WHERE ei.t=e.name AND NOT EXISTS(
  SELECT 1 FROM pg_catalog.pg_index ix JOIN pg_catalog.pg_class ic ON ic.oid=ix.indexrelid
  WHERE ix.indrelid=c.oid AND ic.relname=ei.n AND ix.indisvalid AND ix.indisready
 ) ORDER BY ei.n) AS indexes,
 COALESCE(c.relrowsecurity,false) AS rls,
 (EXISTS(SELECT 1 FROM pg_catalog.aclexplode(COALESCE(c.relacl,pg_catalog.acldefault('r',c.relowner))) acl WHERE acl.grantee=0)
 OR EXISTS(SELECT 1 FROM pg_catalog.pg_attribute a CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) acl WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped AND acl.grantee=0)) AS "publicAccess",
 CASE WHEN c.oid IS NULL THEN false ELSE EXISTS(
  SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname IN ('anon','authenticated')
  AND (pg_catalog.has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR pg_catalog.has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))
 ) END AS "apiAccess",
 CASE WHEN c.oid IS NULL THEN false ELSE (
  pg_catalog.has_table_privilege(current_user,c.oid,'SELECT') AND pg_catalog.has_table_privilege(current_user,c.oid,'INSERT')
  AND (e.name='PlatformOperationsAudit' OR pg_catalog.has_table_privilege(current_user,c.oid,'UPDATE'))
  AND (EXISTS(SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname=current_user AND (r.rolsuper OR r.rolbypassrls))
    OR (NOT c.relforcerowsecurity AND pg_catalog.pg_has_role(current_user,c.relowner,'USAGE')))
 ) END AS "backendAccess"
 FROM expected_tables e LEFT JOIN pg_catalog.pg_namespace n ON n.nspname='public'
 LEFT JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relname=e.name AND c.relkind IN ('r','p')
 ORDER BY e.name
 `;
}
export function readinessChecks(rows:CatalogRow[]):ReadinessCheck[]{
 const checks:ReadinessCheck[]=[];
 for(const [table,label] of [["PlatformOperationsRecord","Operations records"],["PlatformOperationsAudit","Operations audit"]]){
  const r=rows.find(x=>x.tableName===table);
  if(!r?.present){checks.push({key:table,label,status:"blocked",detail:"Table missing. Apply the cumulative Phase 16 SQL."});continue;}
  const schemaOK=!r.columns.length&&r.primaryKey;
  checks.push({key:table+":schema",label:label+" · schema",status:schemaOK?"ready":"blocked",detail:schemaOK?"Expected columns and primary key found.":[r.columns.length?"Missing or incompatible: "+r.columns.join(", "):"",!r.primaryKey?"Primary key missing or incompatible.":""].filter(Boolean).join(" ")});
  checks.push({key:table+":index",label:label+" · indexes",status:r.indexes.length?"blocked":"ready",detail:r.indexes.length?"Missing or invalid: "+r.indexes.join(", "):"Required indexes found."});
  const protectedTable=r.rls&&!r.publicAccess&&!r.apiAccess;
  checks.push({key:table+":security",label:label+" · API protection",status:protectedTable?"ready":"blocked",detail:protectedTable?"RLS enabled; public, anon and authenticated table/column grants absent.":"Check RLS and revoke public/anon/authenticated table or column privileges."});
  checks.push({key:table+":backend",label:label+" · backend access",status:r.backendAccess?"ready":"blocked",detail:r.backendAccess?"Configured backend has required privileges and RLS access.":"The backend database role lacks required privileges or RLS bypass/ownership. Review its connection role."});
 }
 return checks;
}
export function capacityCheck(c:ReadinessCapacity):ReadinessCheck{
 return {key:"capacity",label:"Operations workspace capacity",status:c.active>c.limit?"blocked":c.active>=Math.floor(c.limit*.8)?"warning":"ready",detail:c.active+" / "+c.limit+" active records in the current workspace snapshot. Confirmed reviews are separate."};
}
