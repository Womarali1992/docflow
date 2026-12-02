/**
 * Engagements — the unit of work a checklist hangs off ("2026 Individual Tax
 * Return"). The advisor creates and closes them; the client can read their own
 * and nothing else.
 *
 * State changes are explicit verbs, never a permissive PATCH (invariant 5):
 * PATCH edits wording and dates, `close` / `reopen` move the engagement.
 */
import { type Request as ExpressRequest, type Response as ExpressResponse } from 'express';
import { asyncRouter } from './async-router.js';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../db/client.js';
import { authenticate, requireProvider } from '../middleware/auth.js';
import { INSTRUCTIONS_MAX, NAME_MAX } from '../security/limits.js';
import { audit, auditRequest } from '../db/audit.js';
import { recordActivity } from '../db/activity-log.js';
import { itemsToRequests, type TemplateItem } from '../workflow/starter-templates.js';
import { serializeDocument, serializeEngagement, serializeRequest } from './serialize.js';
import { attachmentsByRequest } from '../workflow/attachments.js';
import { correctionsByRequest } from '../workflow/corrections.js';
import { exportFilename, manifestCsv, planExport } from '../workflow/export.js';
import { contentDisposition } from '../files/filename.js';
import { ZipFile } from 'yazl';
import { advisorOnly, badRequest, findClient, findEngagement, findTemplate, notFound, queryId, requireOpenEngagement } from './scope.js';
import { notify } from '../notify.js';
import { remindNow } from '../jobs/handlers/reminders.js';

const router = asyncRouter();
router.use(authenticate);

/**
 * Load-then-check, in that order: an engagement the caller cannot see is 404 so
 * the id is never confirmed, and only a visible one turns a wrong role into 403.
 * (`POST /engagements` has no id to hide, so it keeps `requireProvider`.)
 */
async function loadForAdvisor(req: ExpressRequest, res: ExpressResponse) {
  const engagement = await findEngagement(req.auth!, req.params.id);
  if (!engagement) {
    notFound(res);
    return null;
  }
  if (req.auth!.kind !== 'provider') {
    advisorOnly(res);
    return null;
  }
  return engagement;
}

const KINDS = ['individual_tax', 'business_tax', 'other'] as const;

const createSchema = z.object({
  clientId: z.string().uuid(),
  title: z.string().min(1).max(NAME_MAX),
  kind: z.enum(KINDS).optional(),
  taxYear: z.number().int().min(1900).max(2200).nullable().optional(),
});

/**
 * Where each engagement's checklist stands, in one grouped query.
 *
 * The alternative — reading every engagement's tree to count its lines — turns
 * a client page with eight engagements into nine round trips, so the numbers
 * come back with the list. `overdue` repeats the definition in
 * `serialize.ts#isOverdue` (outstanding *and* past its date); the two must move
 * together, which is why the statuses are spelled out rather than implied.
 */
async function countRequestsByEngagement(ids: string[], now: Date) {
  const counts = new Map<string, { total: number; outstanding: number; submitted: number; accepted: number; waived: number; overdue: number }>();
  if (ids.length === 0) return counts;

  const rows = await db
    .select({
      engagementId: schema.requests.engagementId,
      total: sql<number>`count(*)::int`,
      outstanding: sql<number>`count(*) FILTER (WHERE ${schema.requests.status} IN ('requested', 'needs_correction'))::int`,
      submitted: sql<number>`count(*) FILTER (WHERE ${schema.requests.status} IN ('submitted', 'in_review'))::int`,
      accepted: sql<number>`count(*) FILTER (WHERE ${schema.requests.status} = 'accepted')::int`,
      waived: sql<number>`count(*) FILTER (WHERE ${schema.requests.status} = 'waived')::int`,
      overdue: sql<number>`count(*) FILTER (WHERE ${schema.requests.status} IN ('requested', 'needs_correction') AND ${schema.requests.dueDate} IS NOT NULL AND ${schema.requests.dueDate} < ${now})::int`,
    })
    .from(schema.requests)
    .where(and(inArray(schema.requests.engagementId, ids), isNull(schema.requests.archivedAt)))
    .groupBy(schema.requests.engagementId);

  for (const row of rows) {
    counts.set(row.engagementId, {
      total: Number(row.total),
      outstanding: Number(row.outstanding),
      submitted: Number(row.submitted),
      accepted: Number(row.accepted),
      waived: Number(row.waived),
      overdue: Number(row.overdue),
    });
  }
  return counts;
}

const NO_REQUESTS = { total: 0, outstanding: 0, submitted: 0, accepted: 0, waived: 0, overdue: 0 } as const;

/* The advisor's engagements (optionally one client's); a client sees only their own. */
router.get('/', async (req, res) => {
  const auth = req.auth!;
  const clientId = queryId(req, res, 'clientId');
  if (clientId === null) return;

  const where =
    auth.kind === 'provider'
      ? clientId
        ? and(eq(schema.engagements.firmId, auth.firmId), eq(schema.engagements.clientId, clientId))
        : eq(schema.engagements.firmId, auth.firmId)
      : eq(schema.engagements.clientId, auth.sub);

  const list = await db.select().from(schema.engagements).where(where).orderBy(desc(schema.engagements.createdAt));
  const counts = await countRequestsByEngagement(list.map((e) => e.id), new Date());

  res.json(
    list.map((e) => ({
      ...serializeEngagement(e),
      requestCounts: counts.get(e.id) ?? { ...NO_REQUESTS },
    }))
  );
});

router.post('/', requireProvider, async (req, res) => {
  const auth = req.auth!;
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid input', issues: parsed.error.issues });

  // A client outside the advisor's list is indistinguishable from a missing one.
  const client = await findClient(auth, parsed.data.clientId);
  if (!client) return notFound(res);

  const now = new Date();
  const [created] = await db
    .insert(schema.engagements)
    .values({
      firmId: auth.firmId,
      clientId: client.id,
      title: parsed.data.title,
      kind: parsed.data.kind ?? 'other',
      taxYear: parsed.data.taxYear ?? null,
      status: 'open',
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  await auditRequest(req, { action: 'engagement.created', targetType: 'engagement', targetId: created.id, clientId: client.id });
  await recordActivity({
    firmId: auth.firmId,
    clientId: client.id,
    type: 'update',
    description: `started engagement: ${created.title}`,
    actorKind: 'provider',
    actorId: auth.sub,
    actorName: auth.name,
    targetId: created.id,
  });

  res.status(201).json(serializeEngagement(created));
});

/**
 * One engagement with everything hanging off it: the checklist, the documents,
 * and each document's current version. One round trip, because this is the
 * screen both portals open on.
 */
router.get('/:id', async (req, res) => {
  const engagement = await findEngagement(req.auth!, req.params.id);
  if (!engagement) return notFound(res);
  const now = new Date();

  const lines = await db
    .select()
    .from(schema.requests)
    .where(eq(schema.requests.engagementId, engagement.id))
    .orderBy(asc(schema.requests.sortOrder), asc(schema.requests.createdAt));
  /* A line taken off the checklist is not part of it: every count on both
     screens reads `requests`. The advisor gets the removed ones on their own,
     to put one back; the client never sees them. */
  const requests = lines.filter((r) => r.archivedAt === null);
  const removed = req.auth!.kind === 'provider' ? lines.filter((r) => r.archivedAt !== null) : [];

  const allDocuments = await db.select().from(schema.documents).where(eq(schema.documents.engagementId, engagement.id));
  // A client does not see a deliverable until it is shared (invariant: 404, not 403).
  const documents = req.auth!.kind === 'client' ? allDocuments.filter((d) => d.kind !== 'deliverable' || d.sharedAt !== null) : allDocuments;

  const versionIds = documents.map((d) => d.currentVersionId).filter((v): v is string => v !== null);
  const versions = versionIds.length
    ? await db.select().from(schema.documentVersions).where(inArray(schema.documentVersions.id, versionIds))
    : [];
  const versionById = new Map(versions.map((v) => [v.id, v]));

  // The attachments of every line in two queries, not two per line (H5).
  const attachments = await attachmentsByRequest(requests.map((r) => r.id));
  const corrections = await correctionsByRequest(requests.filter((r) => r.status === 'needs_correction').map((r) => r.id));

  res.json({
    engagement: serializeEngagement(engagement),
    requests: requests.map((r) => serializeRequest(r, now, attachments.get(r.id) ?? [], corrections.get(r.id) ?? null)),
    ...(req.auth!.kind === 'provider' ? { removedRequests: removed.map((r) => serializeRequest(r, now)) } : {}),
    documents: documents.map((d) => ({
      ...serializeDocument(d),
      currentVersion: d.currentVersionId ? summarizeVersion(versionById.get(d.currentVersionId)) : null,
    })),
  });
});

/**
 * The season-end archive: everything accepted, everything sent back, and a
 * sheet saying what each file is (H8).
 *
 * Advisor only. A client already has the portal, where the same files are one
 * click each and always current; a zip is what a firm needs when a return is
 * filed and the engagement has to become a folder in their own records.
 *
 * Streamed, not buffered. A season of scans is tens of megabytes and there is
 * no reason for all of it to be in memory at once — `yazl` reads each file as
 * the archive is written. That is also why the plan is built *first*: the
 * status code and every header have to be decided before a single byte goes
 * out, because once the stream starts an error can only truncate it.
 */
router.get('/:id/export', requireProvider, async (req, res) => {
  const engagement = await findEngagement(req.auth!, req.params.id);
  if (!engagement) return notFound(res);

  const plan = await planExport(engagement);
  if (plan.included === 0) {
    return res.status(409).json({
      code: 'nothing_to_export',
      error:
        plan.omitted > 0
          ? 'Nothing in this engagement can be exported yet — every accepted file is still being checked or was quarantined.'
          : 'Nothing has been accepted in this engagement yet, so there is nothing to export.',
    });
  }

  const [client] = await db
    .select({ name: schema.clients.name })
    .from(schema.clients)
    .where(eq(schema.clients.id, engagement.clientId));

  /* Audited before the stream opens, and awaited: an export copies a client's
     whole file out of the system, which is exactly the kind of thing the log
     exists to have recorded even if the download itself then fails. */
  await auditRequest(req, {
    action: 'engagement.exported',
    targetType: 'engagement',
    targetId: engagement.id,
    clientId: engagement.clientId,
    meta: { included: plan.included, omitted: plan.omitted, bytes: plan.totalBytes },
  });

  const zip = new ZipFile();
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', contentDisposition('attachment', exportFilename(engagement, client?.name ?? 'client')));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  /* yazl reports a file that vanished or failed to read between the plan and
     the stream as an 'error' on the ZipFile; unhandled, that takes the process
     down. The status is already committed, so the only honest answer is to cut
     the download short — a truncated zip fails to open rather than lying. */
  zip.on('error', () => res.destroy());
  zip.outputStream.pipe(res);

  /* The manifest goes in first, so a truncated download still carries the list
     of what the archive was supposed to contain. */
  zip.addBuffer(Buffer.from(manifestCsv(plan.entries), 'utf8'), 'manifest.csv');
  for (const entry of plan.entries) {
    if (entry.path && entry.absPath) zip.addFile(entry.absPath, entry.path);
  }
  zip.end();
});

/** Just enough of a version for a list row; the full shape is on /documents/:id/versions. */
function summarizeVersion(v: (typeof schema.documentVersions.$inferSelect) | undefined) {
  if (!v) return null;
  return {
    id: v.id,
    versionNo: v.versionNo,
    originalFilename: v.originalFilename,
    mimeType: v.mimeType,
    sizeBytes: v.sizeBytes,
    scanStatus: v.scanStatus,
    available: v.scanStatus === 'clean' && v.publishedAt !== null,
    createdAt: v.createdAt,
  };
}

/* Wording and dates only. Status moves through close/reopen. */
const patchSchema = z.object({
  title: z.string().min(1).max(NAME_MAX).optional(),
  kind: z.enum(KINDS).optional(),
  taxYear: z.number().int().min(1900).max(2200).nullable().optional(),
});

router.patch('/:id', async (req, res) => {
  const engagement = await loadForAdvisor(req, res);
  if (!engagement) return;

  const parsed = patchSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid input', issues: parsed.error.issues });

  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(schema.engagements)
      .set({ ...parsed.data, updatedAt: new Date() })
      .where(eq(schema.engagements.id, engagement.id))
      .returning();
    await auditRequest(req, {
      action: 'engagement.edited', targetType: 'engagement', targetId: row.id, clientId: row.clientId,
      meta: { fields: Object.keys(parsed.data) },
    }, tx);
    return row;
  });
  res.json(serializeEngagement(updated));
});

router.post('/:id/close', async (req, res) => {
  const engagement = await loadForAdvisor(req, res);
  if (!engagement) return;

  const now = new Date();
  const [updated] = await db
    .update(schema.engagements)
    .set({ status: 'closed', closedAt: engagement.closedAt ?? now, updatedAt: now })
    .where(eq(schema.engagements.id, engagement.id))
    .returning();

  await auditRequest(req, {
    action: 'engagement.closed',
    targetType: 'engagement',
    targetId: engagement.id,
    clientId: engagement.clientId,
  });
  res.json(serializeEngagement(updated));
});

/**
 * "Remind them now." The morning run's notice, sent today, for this
 * engagement's outstanding lines — at most one reminder per client per day,
 * whoever sends it (see `remindNow`).
 */
router.post('/:id/remind', async (req, res) => {
  const auth = req.auth!;
  const engagement = await loadForAdvisor(req, res);
  if (!engagement) return;
  if (!(await requireOpenEngagement(res, auth, engagement))) return;

  const outcome = await remindNow(engagement);
  if (!outcome.ok) {
    const message = {
      engagement_closed: 'This engagement is closed. Reopen it before reminding the client.',
      nothing_outstanding: 'Nothing on this checklist is waiting on the client.',
      already_reminded: 'They have already been reminded today. The next reminder can go tomorrow.',
    }[outcome.code];
    return res.status(outcome.code === 'already_reminded' ? 409 : 400).json({ error: message, code: outcome.code });
  }

  await auditRequest(req, {
    action: 'engagement.reminded',
    targetType: 'engagement',
    targetId: engagement.id,
    clientId: engagement.clientId,
    meta: { items: outcome.items },
  });
  await recordActivity({
    firmId: engagement.firmId,
    clientId: engagement.clientId,
    type: 'update',
    description: `sent a reminder about ${outcome.items} item${outcome.items === 1 ? '' : 's'}`,
    actorKind: 'provider',
    actorId: auth.sub,
    actorName: auth.name,
    targetId: engagement.id,
  });
  res.json({ items: outcome.items, emailQueued: outcome.emailQueued });
});

router.post('/:id/reopen', async (req, res) => {
  const engagement = await loadForAdvisor(req, res);
  if (!engagement) return;

  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(schema.engagements)
      .set({ status: 'open', closedAt: null, updatedAt: new Date() })
      .where(eq(schema.engagements.id, engagement.id))
      .returning();
    await auditRequest(req, {
      action: 'engagement.reopened', targetType: 'engagement', targetId: row.id, clientId: row.clientId,
    }, tx);
    return row;
  });
  res.json(serializeEngagement(updated));
});

/**
 * Add checklist lines: either from a template or as explicit items. Both forms
 * append, so applying a second template to an engagement adds to the list
 * rather than replacing what the client may already have answered.
 */
const itemSchema = z.object({
  key: z.string().max(NAME_MAX).optional(),
  title: z.string().min(1).max(NAME_MAX),
  category: z.string().max(NAME_MAX).nullable().optional(),
  instructions: z.string().max(INSTRUCTIONS_MAX).nullable().optional(),
  required: z.boolean().optional(),
  dueOffsetDays: z.number().int().min(0).max(3650).optional(),
});

const bulkSchema = z
  .object({
    templateId: z.string().uuid().optional(),
    items: z.array(itemSchema).max(200).optional(),
    dueDate: z.string().datetime().nullable().optional(),
  })
  .refine((v) => Boolean(v.templateId) !== Boolean(v.items), {
    message: 'Provide exactly one of templateId or items',
  });

router.post('/:id/requests', async (req, res) => {
  const auth = req.auth!;
  const engagement = await loadForAdvisor(req, res);
  if (!engagement) return;
  if (!(await requireOpenEngagement(res, auth, engagement))) return;

  const parsed = bulkSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid input', issues: parsed.error.issues });

  let items: TemplateItem[];
  if (parsed.data.templateId) {
    const template = await findTemplate(auth, parsed.data.templateId);
    if (!template) return notFound(res);
    items = (template.items as TemplateItem[]) ?? [];
  } else {
    items = (parsed.data.items ?? []).map((i, index) => ({
      key: i.key ?? `item-${index}`,
      title: i.title,
      category: i.category ?? null,
      instructions: i.instructions ?? null,
      required: i.required ?? true,
      dueOffsetDays: i.dueOffsetDays,
    }));
  }
  if (items.length === 0) return badRequest(res, 'Nothing to add: the template has no items.', 'no_items');

  const now = new Date();
  // Append after whatever is already on the list, so a second template does not
  // renumber lines the client has already been answering.
  const [last] = await db
    .select({ sortOrder: schema.requests.sortOrder })
    .from(schema.requests)
    .where(eq(schema.requests.engagementId, engagement.id))
    .orderBy(desc(schema.requests.sortOrder))
    .limit(1);
  const nextOrder = (last?.sortOrder ?? -1) + 1;

  const dueDate = parsed.data.dueDate ? new Date(parsed.data.dueDate) : null;
  const values = itemsToRequests(
    items,
    { firmId: auth.firmId, clientId: engagement.clientId, engagementId: engagement.id },
    now
  ).map(
    (v, i) => ({
      ...v,
      sortOrder: nextOrder + i,
      // An explicit deadline on the call wins over the template's offset.
      dueDate: dueDate ?? v.dueDate,
    })
  );

  const created = await db.insert(schema.requests).values(values).returning();

  await audit({
    action: 'request.created',
    targetType: 'engagement',
    targetId: engagement.id,
    clientId: engagement.clientId,
    actorKind: 'provider',
    actorId: auth.sub,
    meta: { count: created.length, fromTemplate: parsed.data.templateId ?? null },
  });
  // One notice for the batch: a ten-line checklist is one thing that happened
  // to the client, not ten.
  await notify({
    userKind: 'client',
    userId: engagement.clientId,
    type: 'request.created',
    title: `${created.length} new document${created.length === 1 ? '' : 's'} requested`,
    body: `Your accountant has added ${created.length} item${created.length === 1 ? '' : 's'} to ${engagement.title}.`,
    link: '/portal',
  });
  await recordActivity({
    firmId: auth.firmId,
    clientId: engagement.clientId,
    type: 'update',
    description: `requested ${created.length} document${created.length === 1 ? '' : 's'}`,
    actorKind: 'provider',
    actorId: auth.sub,
    actorName: auth.name,
    targetId: engagement.id,
  });

  res.status(201).json(created.map((r) => serializeRequest(r, now)));
});

export default router;
