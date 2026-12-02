import { asyncRouter } from './async-router.js';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../db/client.js';
import { auditRequest } from '../db/audit.js';
import { authenticate } from '../middleware/auth.js';
import { recordActivity } from '../db/activity-log.js';
import { notify, notifyAdvisors } from '../notify.js';
import { MESSAGE_MAX } from '../security/limits.js';

const router = asyncRouter();
router.use(authenticate);

router.get('/', async (req, res) => {
  const auth = req.auth!;
  const clientId = req.query.clientId as string | undefined;
  const documentId = req.query.documentId as string | undefined;

  let resolvedClientId: string | undefined;
  if (auth.kind === 'client') {
    resolvedClientId = auth.sub;
  } else {
    if (!clientId) return res.status(400).json({ error: 'clientId required' });
    resolvedClientId = clientId;
    // The client has to be one of the firm's.
    const [c] = await db.select().from(schema.clients).where(eq(schema.clients.id, resolvedClientId));
    if (!c || c.firmId !== auth.firmId) return res.status(404).json({ error: 'Not found' });
  }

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

  let clientId: string;
  if (auth.kind === 'client') {
    clientId = auth.sub;
  } else {
    if (!parsed.data.clientId) return res.status(400).json({ error: 'clientId required' });
    clientId = parsed.data.clientId;
    const [c] = await db.select().from(schema.clients).where(eq(schema.clients.id, clientId));
    if (!c || c.firmId !== auth.firmId) return res.status(404).json({ error: 'Not found' });
  }

  const conditions = [
    eq(schema.messages.clientId, clientId),
    isNull(schema.messages.readAt),
    sql`${schema.messages.senderKind}::text <> ${auth.kind}`,
  ];
  if (parsed.data.documentId) conditions.push(eq(schema.messages.documentId, parsed.data.documentId));

  const updated = await db
    .update(schema.messages)
    .set({ readAt: new Date() })
    .where(and(...conditions))
    .returning({ id: schema.messages.id });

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

  let clientId: string;
  const firmId = auth.firmId;

  if (auth.kind === 'client') {
    clientId = auth.sub;
  } else {
    if (!parsed.data.clientId) return res.status(400).json({ error: 'clientId required' });
    clientId = parsed.data.clientId;
    const [c] = await db.select().from(schema.clients).where(eq(schema.clients.id, clientId));
    if (!c || c.firmId !== firmId) return res.status(404).json({ error: 'Not found' });
  }

  const msg = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(schema.messages)
      .values({
        clientId,
        firmId,
        documentId: parsed.data.documentId,
        senderKind: auth.kind,
        senderId: auth.sub,
        senderName: auth.name,
        content: parsed.data.content,
      })
      .returning();
    await auditRequest(req, { action: 'message.sent', targetType: 'message', targetId: row.id, clientId }, tx);
    return row;
  });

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
    description: parsed.data.documentId ? `sent message about a document` : `sent a message`,
    actorKind: auth.kind,
    actorId: auth.sub,
    actorName: auth.name,
    targetId: msg.id,
  });

  res.status(201).json(msg);
});

export default router;
