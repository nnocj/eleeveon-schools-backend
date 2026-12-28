import { Prisma } from "@prisma/client";
import type { Scope } from "./operations-core";
/** Server-scoped activity only; no conversation content or customer identifiers. */
export function hubActivityQuery(s:Scope){
 const allowed=s.role==="developer"?Prisma.sql`TRUE`:s.teamIds.length?Prisma.sql`c."assigneeId"=${s.userId} AND c."teamId"=t.id AND t.id IN (${Prisma.join(s.teamIds)})`:Prisma.sql`FALSE`;
 const prefix="ELEEVEON_E2EE_V1:";
 return Prisma.sql`
 WITH permitted AS (
 SELECT c.id,c.version,f.id AS feedback_id,f."createdAt" AS opened_at,f."updatedAt" AS changed_at,f.status,f.metadata,
 COALESCE(f.metadata #> ARRAY['supportChatPreferences',${s.userId}]::text[],'{}'::jsonb) AS pref
 FROM public."PlatformOperationsRecord" c
 JOIN public."PlatformOperationsRecord" s ON s.id=c."schoolRecordId" AND s."accountId"=c."accountId" AND s.kind='school' AND NOT s."isDeleted"
 JOIN public."PlatformOperationsRecord" t ON t.id=s.data->>'supportTeamId' AND t."accountId"=c."accountId" AND t.kind='team' AND NOT t."isDeleted" AND t.data->>'workspace'='customer'
 JOIN public."PlatformFeedback" f ON f.id=c.data->>'hubConversationId' AND f."accountId"=s.data->>'linkedAccountId' AND f."accountId"<>c."accountId"
 WHERE c."accountId"=${s.accountId} AND c.kind='support' AND NOT c."isDeleted" AND (${allowed})
 AND f.metadata->>'origin' IN ('eleeveon_center','platform_outreach') AND f.metadata->'e2ee'='false'::jsonb
 AND LEFT(f.description,${prefix.length}::integer)<>${prefix}
 AND COALESCE(f.metadata #>> ARRAY['supportChatPreferences',${s.userId},'hiddenAt']::text[],'')=''
 ORDER BY c.id LIMIT 5001
 ), read_state AS (
 SELECT p.*, CASE WHEN jsonb_typeof(p.pref->'operationsReadAtMs')='number' THEN (p.pref->>'operationsReadAtMs')::numeric ELSE NULL END AS read_ms,
 COALESCE(p.pref->>'operationsReadId','') AS read_id FROM permitted p
 )
 SELECT p.id,p.version,md5(concat_ws('|',p.version::text,p.changed_at::text,p.status,p.metadata->>'supportDeletedMessageIds',p.pref->>'hiddenMessageIds')) AS revision,
 (CASE WHEN p.metadata->>'origin'='eleeveon_center' AND (p.read_ms IS NULL OR EXTRACT(EPOCH FROM p.opened_at)*1000>p.read_ms) THEN 1 ELSE 0 END +
 (SELECT count(*) FROM public."PlatformFeedbackMessage" m
 WHERE m."feedbackId"=p.feedback_id AND NOT m.internal AND m."authorType"='school'
 AND LEFT(m.body,${prefix.length}::integer)<>${prefix}
 AND NOT COALESCE((p.metadata->'supportDeletedMessageIds') ? m.id,FALSE)
 AND NOT COALESCE((p.pref->'hiddenMessageIds') ? m.id,FALSE)
 AND (p.read_ms IS NULL OR EXTRACT(EPOCH FROM m."createdAt")*1000>p.read_ms OR
 (EXTRACT(EPOCH FROM m."createdAt")*1000=p.read_ms AND m.id>p.read_id))
 ))::integer AS "unreadCount" FROM read_state p ORDER BY p.id
 `;
}
