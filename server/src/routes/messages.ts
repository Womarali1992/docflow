import { asyncRouter } from './async-router.js';
import type { Response } from 'express';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../db/client.js';
import { auditRequest } from '../db/audit.js';
import { authenticate, type AuthPayload } from '../middleware/auth.js';
import { recordActivity } from '../db/activity-log.js';
import { notify, notifyAdvisors } from '../notify.js';
import { MESSAGE_MAX } from '../security/limits.js';
import { badRequest, findClient, findDocument, notFound, queryId } from './scope.js';

const router = asyncRouter();
router.use(authenticate);

async function threadClientId(auth: AuthPayload, res: Response, requested: string | undefined): Promise<string | null> {
  if (auth.kind === 'client') return auth.sub;
  if (!requested) {
    badRequest(res, 'clientId required');
    return null;
  }
  const client = await findClient(auth, requested);
  if (client) return client.id;
  notFound(res);
  return null;
}

async function documentBelongsToThread(tx: Pick<typeof db, 'select'>, auth: AuthPayload, clientId: string, documentId: string): Promise<boolean> {
  const document = await findDocument(auth, documentId, tx);
  return document?.clientId === clientId;
}

router.get('/', async (req, res) => {
  const auth = req.auth!;
  const clientId = queryId(req, res, 'clientId');
  if (clientId === null) return;
  const documentId = queryId(req, res, 'documentId');
  if (documentId === null) return;
  const resolvedClientId = await threadClientId(auth, res, clientId);
  if (!resolvedClientId) return;

  const conditions = [eq(schema.messages.clientId, resolvedClientId)];
  if (documentId) conditions.push(eq(schema.messages.documentId, documentId));

  const list = await db
    .select()
    .from(schema.messages)
    .where(and(...conditions))
    .orderBy(asc(schema.messages.createdAt));
  res.json(list);
});

/* Mark messages from the other party as read (clears unread counters). */
const readSchema = z.object({
  clientId: z.string().uuid().optional(),
  documentId: z.string().uuid().optional(),
});

router.patch('/read', async (req, res) => {
  const auth = req.auth!;
  const parsed = readSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid input', issues: parsed.error.issues });

  const clientId = await threadClientId(auth, res, parsed.data.clientId);
  if (!clientId) return;
  const { documentId } = parsed.data;

  const conditions = [
    eq(schema.messages.clientId, clientId),
    isNull(schema.messages.readAt),
    sql`${schema.messages.senderKind}::text <> ${auth.kind}`,
  ];
  if (documentId) conditions.push(eq(schema.messages.documentId, documentId));

  const updated = await db.transaction(async (tx) => {
    if (documentId && !(await documentBelongsToThread(tx, auth, clientId, documentId))) return null;
    return tx.update(schema.messages).set({ readAt: new Date() }).where(and(...conditions)).returning({ id: schema.messages.id });
  });
  if (!updated) return notFound(res);

  res.json({ updated: updated.length });
});

const sendSchema = z.object({
  clientId: z.string().uuid().optional(),
  documentId: z.string().uuid().optional(),
  content: z.string().min(1).max(MESSAGE_MAX),
});

router.post('/', async (req, res) => {
  const auth = req.auth!;
  const parsed = sendSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid input', issues: parsed.error.issues });

  const firmId = auth.firmId;
  const clientId = await threadClientId(auth, res, parsed.data.clientId);
  if (!clientId) return;
  const { documentId } = parsed.data;

  const msg = await db.transaction(async (tx) => {
    if (documentId && !(await documentBelongsToThread(tx, auth, clientId, documentId))) return null;
    const [row] = await tx
      .insert(schema.messages)
      .values({
        clientId,
        firmId,
        documentId,
        senderKind: auth.kind,
        senderId: auth.sub,
        senderName: auth.name,
        content: parsed.data.content,
      })
      .returning();
    await auditRequest(req, { action: 'message.sent', targetType: 'message', targetId: row.id, clientId }, tx);
    return row;
  });
  if (!msg) return notFound(res);

  /* To the other side of the thread, and never with the message text: the
     notification list is glanced at, and a subject line is not a safe place
     for something a client wrote about their tax affairs. */
  if (auth.kind === 'client') {
    await notifyAdvisors(clientId, { type: 'message.new', title: `New message from ${auth.name}`, link: `/clients/${clientId}` });
  } else {
    await notify({
      userKind: 'client',
      userId: clientId,
      type: 'message.new',
      title: 'New message from your accountant',
      link: '/portal/messages',
    });
  }
  await recordActivity({
    firmId,
    clientId,
    type: 'message',
    description: documentId ? 'sent message about a document' : 'sent a message',
    actorKind: auth.kind,
    actorId: auth.sub,
    actorName: auth.name,
    targetId: msg.id,
  });

  res.status(201).json(msg);
});

export default router;
