/**
 * The audit log (invariant 11: append-only, enforced by a trigger in 0007).
 *
 * It records *that* something happened — who, to what, when, from where — and
 * never what was inside it. No passwords, tokens, document bytes, message text
 * or email addresses in the clear: an email is hashed, so a log can confirm
 * "this address failed to sign in eleven times" without carrying the address.
 *
 * Writing must never break the action being audited. `audit()` therefore logs
 * and swallows its own failures — a full disk should not stop a client from
 * uploading a document. Anything that truly must be transactional passes `tx`.
 */
import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { db, schema } from './client.js';

/** Vocabulary of audited events. Extended as C2.2-C5.2 wire the rest of them up. */
export type AuditAction =
  | 'auth.login'
  | 'auth.login_failed'
  | 'auth.logout'
  | 'auth.provider_signed_up'
  | 'auth.mfa_enrollment_started'
  | 'auth.mfa_enrolled'
  | 'auth.mfa_verified'
  | 'auth.mfa_failed'
  | 'auth.recovery_codes_regenerated'
  | 'auth.password_changed'
  | 'auth.password_reset'
  | 'auth.reset_link_created'
  | 'session.revoked'
  | 'invitation.created'
  | 'invitation.accepted'
  | 'client.created'
  | 'client.edited'
  | 'client.reset_link_created'
  | 'client.deactivated'
  | 'client.reactivated'
  /* An advisor removed a client's authenticator so they can enroll a new one (2026-10-28 audit). */
  | 'client.mfa_reset'
  /* An advisor moved a client's sign-in address (2026-10-28 audit). */
  | 'client.email_changed'
  /* A client given to another advisor of the firm, or to nobody (FIRM-BOOK-PLAN F5). */
  | 'client.reassigned'
  /* The firm's team (F4): an owner invites, deactivates and reactivates advisors. */
  | 'staff.invited'
  | 'staff.invitation_accepted'
  | 'staff.deactivated'
  | 'staff.reactivated'
  | 'engagement.created'
  | 'engagement.closed'
  | 'engagement.reopened'
  | 'engagement.edited'
  /* A whole engagement copied out as a zip — every accepted file and every
     shared deliverable leaving the system at once (H8). */
  | 'engagement.exported'
  /* An advisor pressed "Remind now" (2026-10-28 audit). */
  | 'engagement.reminded'
  | 'request.created'
  | 'request.accepted'
  | 'request.correction_requested'
  | 'request.waived'
  | 'request.reopened'
  | 'request.edited'
  | 'request.responded'
  /* A line taken off the checklist before anything was sent for it, and put back (2026-10-28 audit). */
  | 'request.removed'
  | 'request.restored'
  | 'document.published'
  | 'document.created'
  | 'document.edited'
  /* Stored and queued for a re-scan: the honest name for a 202, and the row a
     later `document.published` from the scan-retry job pairs with (H3). */
  | 'document.received'
  | 'document.quarantined'
  | 'document.downloaded'
  | 'document.previewed'
  | 'document.shared'
  | 'document.unshared'
  | 'document.archived'
  /* An archived file brought back by an advisor (2026-11-11 audit, finding 8). */
  | 'document.unarchived'
  /* The client took back a file they sent, before the advisor decided on it (2026-10-28 audit). */
  | 'document.withdrawn'
  | 'template.created'
  | 'template.edited'
  | 'template.deleted'
  | 'message.sent'
  | 'admin.action'
  | 'backup.run'
  /* An advisor put a failed background job back in the queue (H7). */
  | 'job.retried'
  | 'legacy.import';

export interface AuditEntry {
  action: AuditAction;
  targetType: string;
  targetId?: string | null;
  /** Which client's file this belongs to, so an advisor can read one client's history. */
  clientId?: string | null;
  actorKind?: 'provider' | 'client' | 'admin' | 'system' | null;
  actorId?: string | null;
  ip?: string | null;
  /** Small, non-confidential context: counts, statuses, reasons. Never content. */
  meta?: Record<string, unknown>;
}

/** Executor: the shared connection, or a transaction when the row must land with the change. */
type Executor = Pick<typeof db, 'insert'>;

/**
 * Hash an email before it goes anywhere near the log (plan: "login success /
 * failure (email hashed)"). Same address always yields the same digest, so
 * repeated failures are still countable.
 */
export function hashedEmail(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 32);
}

/** The caller's IP, or null. Behind Caddy this is the real client (TRUST_PROXY=1). */
export function ipOf(req: Pick<Request, 'ip'> | null | undefined): string | null {
  return req?.ip ?? null;
}

/**
 * Records one event. Never throws: an audit failure is logged to the console and
 * the caller carries on, because losing the action would be worse than losing
 * its record. Pass `tx` when the two must succeed or fail together.
 */
export async function audit(entry: AuditEntry, tx?: Executor): Promise<void> {
  try {
    await (tx ?? db).insert(schema.auditLog).values({
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId ?? null,
      clientId: entry.clientId ?? null,
      actorKind: entry.actorKind ?? null,
      actorId: entry.actorId ?? null,
      ip: entry.ip ?? null,
      meta: entry.meta ?? {},
    });
  } catch (err) {
    if (tx) throw err; // Inside a transaction the caller asked for atomicity — honour it.
    console.error(`[audit] could not record ${entry.action} on ${entry.targetType}:`, err instanceof Error ? err.message : err);
  }
}

/**
 * Convenience for routes: pulls actor and IP off the request. Pass `tx` when
 * the log line has to land with the change it describes — a decision that moved
 * a request and no record of who made it is worse than no decision at all.
 */
export async function auditRequest(
  req: Pick<Request, 'ip'> & { auth?: { sub: string; kind: 'provider' | 'client' } },
  entry: Omit<AuditEntry, 'actorKind' | 'actorId' | 'ip'>,
  tx?: Executor
): Promise<void> {
  await audit(
    {
      ...entry,
      actorKind: req.auth?.kind ?? null,
      actorId: req.auth?.sub ?? null,
      ip: ipOf(req),
    },
    tx
  );
}
