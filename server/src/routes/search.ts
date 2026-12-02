/**
 * Search across a firm's file: documents and checklist lines.
 *
 * Scoping is not a filter the caller can widen — an advisor searches their own
 * firm, a client searches their own documents and never sees an unshared
 * deliverable. A `clientId` in the query narrows an advisor's search; from a
 * client it is ignored entirely rather than honoured or rejected.
 */
import { asyncRouter } from './async-router.js';
import { and, desc, eq, ilike, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import { db, schema } from '../db/client.js';
import { authenticate } from '../middleware/auth.js';
import { NAME_MAX } from '../security/limits.js';
import { serializeDocument, serializeRequest } from './serialize.js';
import { attachmentsByRequest } from '../workflow/attachments.js';
import { correctionsByRequest } from '../workflow/corrections.js';
import { queryId } from './scope.js';

const router = asyncRouter();
router.use(authenticate);

const LIMIT = 50;

/** Escapes the LIKE wildcards so a search for "100%" does not match everything. */
function likeTerm(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

router.get('/', async (req, res) => {
  const auth = req.auth!;
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, NAME_MAX) : '';
  const category = typeof req.query.category === 'string' ? req.query.category.slice(0, NAME_MAX) : undefined;
  const status = typeof req.query.status === 'string' ? req.query.status : undefined;
  const yearRaw = typeof req.query.year === 'string' ? Number.parseInt(req.query.year, 10) : NaN;
  const year = Number.isFinite(yearRaw) ? yearRaw : undefined;
  const clientIdParam = queryId(req, res, 'clientId');
  if (clientIdParam === null) return;

  if ((!q && !category && !status && year === undefined) || (year !== undefined && Math.abs(year) > 2147483647)) {
    return res.json({ query: '', documents: [], requests: [], truncated: false });
  }

  const term = q ? likeTerm(q) : null;
  const engagementsInYear = year === undefined ? undefined : db
    .select({ id: schema.engagements.id })
    .from(schema.engagements)
    .where(eq(schema.engagements.taxYear, year));

  /* -------------------------------------------------------------- documents */
  const docScope =
    auth.kind === 'provider'
      ? [eq(schema.documents.firmId, auth.firmId), ...(clientIdParam ? [eq(schema.documents.clientId, clientIdParam)] : [])]
      : [
          eq(schema.documents.clientId, auth.sub),
          or(eq(schema.documents.kind, 'client_upload'), isNull(schema.documents.kind), isNotNull(schema.documents.sharedAt))!,
        ];

  const docConditions = [...docScope, isNull(schema.documents.archivedAt)];
  if (term) {
    docConditions.push(
      or(ilike(schema.documents.displayName, term), ilike(schema.documents.name, term), ilike(schema.documents.category, term))!
    );
  }
  if (category) docConditions.push(eq(schema.documents.category, category));
  if (engagementsInYear) docConditions.push(inArray(schema.documents.engagementId, engagementsInYear));

  const documents = await db
    .select()
    .from(schema.documents)
    .where(and(...docConditions))
    .orderBy(desc(schema.documents.uploadedAt))
    .limit(LIMIT + 1);

  /* --------------------------------------------------------------- requests */
  const reqScope =
    auth.kind === 'provider'
      ? [eq(schema.requests.firmId, auth.firmId), ...(clientIdParam ? [eq(schema.requests.clientId, clientIdParam)] : [])]
      : [eq(schema.requests.clientId, auth.sub)];

  const reqConditions = [...reqScope, isNull(schema.requests.archivedAt)];
  if (term) reqConditions.push(or(ilike(schema.requests.title, term), ilike(schema.requests.category, term))!);
  if (category) reqConditions.push(eq(schema.requests.category, category));
  if (status && ['requested', 'submitted', 'in_review', 'needs_correction', 'accepted', 'waived'].includes(status)) {
    reqConditions.push(eq(schema.requests.status, status as 'requested'));
  }
  if (engagementsInYear) reqConditions.push(inArray(schema.requests.engagementId, engagementsInYear));

  const requests = await db
    .select()
    .from(schema.requests)
    .where(and(...reqConditions))
    .orderBy(desc(schema.requests.updatedAt))
    .limit(LIMIT + 1);

  const now = new Date();
  const truncated = documents.length > LIMIT || requests.length > LIMIT;
  const hits = requests.slice(0, LIMIT);
  const attachments = await attachmentsByRequest(hits.map((r) => r.id));
  const corrections = await correctionsByRequest(hits.filter((r) => r.status === 'needs_correction').map((r) => r.id));

  res.json({
    query: q,
    truncated,
    documents: documents.slice(0, LIMIT).map(serializeDocument),
    requests: hits.map((r) => serializeRequest(r, now, attachments.get(r.id) ?? [], corrections.get(r.id) ?? null)),
  });
});

export default router;
