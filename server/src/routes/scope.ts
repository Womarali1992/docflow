/**
 * Tenant scoping for every workflow resource (invariant 4: cross-tenant → 404).
 *
 * Each loader answers "may this caller see this row, and which row is it?" in
 * one place. They return null for *both* "does not exist" and "belongs to
 * someone else", so a 404 never confirms that an id exists in another firm —
 * an advisor probing ids learns nothing, and neither does a client.
 *
 * Visibility rules that live here rather than in each route:
 *   - a client sees only their own rows;
 *   - a client sees a deliverable only once it has been shared;
 *   - an advisor sees every row of their own firm, whoever the client is
 *     assigned to: assignment decides who is told, never who may look.
 */
import type { Request, Response } from 'express';
import { and, eq, isNotNull, isNull, ne, or } from 'drizzle-orm';
import { db, schema } from '../db/client.js';
import type { AuthPayload } from '../middleware/auth.js';
import type { Document, DocumentVersion, Engagement, Request as RequestRow, RequestTemplate } from '../db/schema.js';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const notFound = (res: Response) => res.status(404).json({ error: 'Not found' });
export const advisorOnly = (res: Response) => res.status(403).json({ error: 'Only your advisor can do that.' });
export const clientOnly = (res: Response) => res.status(403).json({ error: 'Only the client can do that.' });

/** What a client is told about a line that was taken off their list while they had it open. */
export const REQUEST_REMOVED = 'Your accountant has taken this item off your list. There is nothing to send for it.';

export function badRequest(res: Response, error: string, code?: string) {
  return res.status(400).json(code ? { error, code } : { error });
}

/** What each side is told when a closed engagement refuses a change. */
const ENGAGEMENT_CLOSED = {
  provider: 'This engagement is closed. Reopen it to make changes.',
  client: 'That work has been closed. Ask your accountant to reopen it.',
} as const;

/**
 * A closed engagement takes no change to its checklist and no decision
 * (decision of 2026-11-11). Before the audit this check was written five times
 * with three different sentences, and nine routes that change a line or a file
 * had none (finding 6).
 *
 * Every route that makes such a change calls this right after loading what it
 * acts on and checking the caller's role, before reading the body, so the
 * refusal is the same whatever was sent. Sharing, archiving, filing, messages
 * and export may act on a closed engagement; the route-table test in
 * `workflow.test.ts` names each one with its reason, and fails on a new route
 * that neither calls this nor is named there.
 *
 * True when the engagement is open, or there is none. Otherwise it answers 400
 * `engagement_closed` and returns false.
 */
export async function requireOpenEngagement(
  res: Response,
  auth: AuthPayload,
  engagement: Pick<Engagement, 'status'> | string | null
): Promise<boolean> {
  if (!engagement) return true;
  const status =
    typeof engagement === 'string'
      ? (
          await db
            .select({ status: schema.engagements.status })
            .from(schema.engagements)
            .where(eq(schema.engagements.id, engagement))
        )[0]?.status
      : engagement.status;
  if (status !== 'closed') return true;
  badRequest(res, ENGAGEMENT_CLOSED[auth.kind], 'engagement_closed');
  return false;
}

/** Rejects a malformed id before it reaches the database. */
export function isId(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Returns undefined when omitted, or null after answering for an invalid ID. */
export function queryId(req: Request, res: Response, name: 'clientId' | 'documentId' | 'engagementId'): string | undefined | null {
  const value = req.query[name];
  if (value === undefined || isId(value)) return value;
  badRequest(res, `${name} must be a valid ID.`, 'bad_id');
  return null;
}

export async function findEngagement(auth: AuthPayload, id: string): Promise<Engagement | null> {
  if (!isId(id)) return null;
  const [row] = await db.select().from(schema.engagements).where(eq(schema.engagements.id, id));
  if (!row) return null;
  if (auth.kind === 'provider' && row.firmId !== auth.firmId) return null;
  if (auth.kind === 'client' && row.clientId !== auth.sub) return null;
  return row;
}

export async function findRequest(auth: AuthPayload, id: string): Promise<RequestRow | null> {
  if (!isId(id)) return null;
  const [row] = await db.select().from(schema.requests).where(eq(schema.requests.id, id));
  if (!row) return null;
  if (auth.kind === 'provider' && row.firmId !== auth.firmId) return null;
  if (auth.kind === 'client' && row.clientId !== auth.sub) return null;
  return row;
}

/**
 * A document the caller may see. The extra rule over the others: a deliverable
 * that has not been shared does not exist as far as the client is concerned —
 * an advisor can prepare a return without the client watching it appear.
 */
export async function findDocument(auth: AuthPayload, id: string, tx?: Pick<typeof db, 'select'>): Promise<Document | null> {
  if (!isId(id)) return null;
  const visibility = auth.kind === 'provider'
    ? eq(schema.documents.firmId, auth.firmId)
    : and(
        eq(schema.documents.clientId, auth.sub),
        or(ne(schema.documents.kind, 'deliverable'), isNull(schema.documents.kind), isNotNull(schema.documents.sharedAt))
      );
  const query = (tx ?? db).select().from(schema.documents).where(and(eq(schema.documents.id, id), visibility));
  // Mutations hold the row through their write so visibility cannot change
  // between checking a shared document and using it.
  const [row] = tx ? await query.for('update') : await query;
  return row ?? null;
}

/** A version, via the document that owns it — so the document's rules apply to it too. */
export async function findVersion(
  auth: AuthPayload,
  documentId: string,
  versionId: string
): Promise<{ document: Document; version: DocumentVersion } | null> {
  const document = await findDocument(auth, documentId);
  if (!document || !isId(versionId)) return null;
  const [version] = await db.select().from(schema.documentVersions).where(eq(schema.documentVersions.id, versionId));
  if (!version || version.documentId !== document.id) return null;
  return { document, version };
}

export async function findTemplate(auth: AuthPayload, id: string): Promise<RequestTemplate | null> {
  if (!isId(id) || auth.kind !== 'provider') return null;
  const [row] = await db.select().from(schema.requestTemplates).where(eq(schema.requestTemplates.id, id));
  if (!row || row.firmId !== auth.firmId) return null;
  return row;
}

/** The same scope for full client rows and projected client details. */
export function clientScope(auth: AuthPayload, id: string) {
  if (!isId(id)) return undefined;
  return and(
    eq(schema.clients.id, id),
    auth.kind === 'provider' ? eq(schema.clients.firmId, auth.firmId) : eq(schema.clients.id, auth.sub)
  );
}

export async function findClient(auth: AuthPayload, id: string) {
  const where = clientScope(auth, id);
  if (!where) return null;
  const [row] = await db.select().from(schema.clients).where(where);
  return row ?? null;
}
