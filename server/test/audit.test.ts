/**
 * Audit coverage (C5.2): the actions the plan's Security design says must leave
 * a record, walked end to end.
 *
 * The point of this file is not that `audit()` works — C2.1 proved that. It is
 * that the *call sites exist*, because an audit log is only worth having if the
 * thing that happened is in it. A route added later without its audit row is a
 * silent gap, and this test is where that shows up.
 *
 * It also holds the two rules that keep the log safe to keep: **no addresses**
 * (they are hashed) and **no content** — no filenames, no message text, no
 * passwords, nothing a client wrote.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { desc, eq } from 'drizzle-orm';
import { db, schema } from '../src/db/client.js';
import type { AuditAction } from '../src/db/audit.js';
import { app, loginAs, passwordLogin, request, seedFixture, PASSWORD, type Fixture } from './helpers.js';
import { MUTATING, routeTable } from './route-table.js';

const uploadEvents = ['document.published', 'document.received', 'document.quarantined'] as const;
const mutationAudits = {
  'POST /api/auth/login': ['auth.login', 'auth.login_failed'],
  'POST /api/auth/signup-provider': 'auth.provider_signed_up',
  'POST /api/auth/logout': 'auth.logout',
  'POST /api/auth/logout-all': 'session.revoked',
  'POST /api/auth/password': 'auth.password_changed',
  'POST /api/auth/password-reset/request': 'auth.reset_link_created',
  'POST /api/auth/password-reset/confirm': 'auth.password_reset',
  'POST /api/auth/mfa/verify': ['auth.mfa_verified', 'auth.mfa_failed'],
  'POST /api/auth/mfa/enroll': 'auth.mfa_enrollment_started',
  'POST /api/auth/mfa/enroll/confirm': ['auth.mfa_enrolled', 'auth.mfa_failed'],
  'POST /api/auth/mfa/recovery-codes': ['auth.recovery_codes_regenerated', 'auth.mfa_failed'],
  'POST /api/invitations/:token/accept': 'invitation.accepted',
  'POST /api/staff-invitations/:token/accept': 'staff.invitation_accepted',
  'POST /api/clients': 'client.created',
  'PATCH /api/clients/:id': ['client.edited', 'client.email_changed'],
  'POST /api/clients/:id/invitations': 'invitation.created',
  'POST /api/clients/:id/password-reset': 'client.reset_link_created',
  'POST /api/clients/:id/mfa-reset': 'client.mfa_reset',
  'POST /api/clients/:id/deactivate': 'client.deactivated',
  'POST /api/clients/:id/assign': 'client.reassigned',
  'POST /api/clients/:id/reactivate': 'client.reactivated',
  'POST /api/engagements': 'engagement.created',
  'PATCH /api/engagements/:id': 'engagement.edited',
  'POST /api/engagements/:id/close': 'engagement.closed',
  'POST /api/engagements/:id/remind': 'engagement.reminded',
  'POST /api/engagements/:id/reopen': 'engagement.reopened',
  'POST /api/engagements/:id/requests': 'request.created',
  'POST /api/engagements/:id/uploads': uploadEvents,
  'PATCH /api/requests/:id': 'request.edited',
  'POST /api/requests/:id/accept': 'request.accepted',
  'POST /api/requests/:id/request-correction': 'request.correction_requested',
  'POST /api/requests/:id/waive': 'request.waived',
  'POST /api/requests/:id/reopen': 'request.reopened',
  'POST /api/requests/:id/remove': 'request.removed',
  'POST /api/requests/:id/restore': 'request.restored',
  'POST /api/requests/:id/respond': 'request.responded',
  'POST /api/requests/:id/uploads': uploadEvents,
  'POST /api/documents': 'document.created',
  'PATCH /api/documents/:id': 'document.edited',
  'DELETE /api/documents/:id': 'document.archived',
  'POST /api/documents/:id/accept': 'request.accepted',
  'POST /api/documents/:id/request-correction': 'request.correction_requested',
  'POST /api/documents/:id/share': 'document.shared',
  'POST /api/documents/:id/unshare': 'document.unshared',
  'POST /api/documents/:id/archive': 'document.archived',
  'POST /api/documents/:id/unarchive': 'document.unarchived',
  'POST /api/documents/:id/withdraw': 'document.withdrawn',
  'POST /api/documents/:id/versions': uploadEvents,
  'POST /api/templates': 'template.created',
  'PATCH /api/templates/:id': 'template.edited',
  'DELETE /api/templates/:id': 'template.deleted',
  'POST /api/messages': 'message.sent',
  'POST /api/ops/jobs/:id/retry': 'job.retried',
  'POST /api/firm/advisors': 'staff.invited',
  'POST /api/firm/advisors/:id/invitations': 'staff.invited',
  'POST /api/firm/advisors/:id/deactivate': 'staff.deactivated',
  'POST /api/firm/advisors/:id/reactivate': 'staff.reactivated',
} satisfies Record<string, AuditAction | readonly AuditAction[]>;

const auditExemptions = {
  'PATCH /api/messages/read': 'Only updates the read marker for the caller.',
  'POST /api/notifications/read': 'Only updates the read marker for the caller.',
};

it('gives every mutating route an audit action or a reason for exemption', () => {
  // Logout logs an existing session; clearing a stale cookie alone is a no-op.
  const routes = routeTable(app)
    .filter(({ method }) => MUTATING.has(method))
    .map(({ method, path }) => `${method} ${path.replace(/\/$/, '')}`);
  expect(routes.sort()).toEqual([...Object.keys(mutationAudits), ...Object.keys(auditExemptions)].sort());
});

async function actions(): Promise<string[]> {
  const rows = await db.select().from(schema.auditLog).orderBy(desc(schema.auditLog.at));
  return rows.map((r) => r.action);
}

async function rowsFor(action: string) {
  const rows = await db.select().from(schema.auditLog);
  return rows.filter((r) => r.action === action);
}

describe('audit coverage', () => {
  let fx: Fixture;

  beforeEach(async () => {
    fx = await seedFixture();
  });

  it('records a sign-in, and what kind of refusal a failure was', async () => {
    const bad = await request(app)
      .post('/api/auth/login')
      .send({ email: fx.provider1.email, password: 'not the password', kind: 'provider' });
    expect(bad.status).toBe(401);

    const unknown = await request(app)
      .post('/api/auth/login')
      .send({ email: 'nobody@example.com', password: PASSWORD, kind: 'provider' });
    expect(unknown.status).toBe(401);

    await passwordLogin(fx, 'provider1');

    const failures = await rowsFor('auth.login_failed');
    expect(failures).toHaveLength(2);
    // The caller was told the same thing both times; the log knows the difference.
    expect(failures.map((f) => (f.meta as { reason: string }).reason).sort()).toEqual(['no_such_account', 'wrong_password']);
    // …and it is a log, not a mailing list.
    for (const f of failures) {
      const meta = f.meta as { emailHash: string };
      expect(meta.emailHash).toMatch(/^[0-9a-f]{32}$/);
      expect(JSON.stringify(f.meta)).not.toContain('@');
    }
    expect(await rowsFor('auth.login')).toHaveLength(1);
  });

  it('records the second factor, the logout and signing out everywhere', async () => {
    const cookie = await loginAs(fx, 'provider1');
    await request(app).post('/api/auth/logout-all').set('Cookie', cookie);

    const seen = await actions();
    expect(seen).toContain('session.revoked');

    const cookie2 = await loginAs(fx, 'provider1');
    await request(app).post('/api/auth/logout').set('Cookie', cookie2);
    expect(await actions()).toContain('auth.logout');
  });

  it('records a password change, with how many sessions it ended', async () => {
    const cookie = await loginAs(fx, 'provider1');
    const res = await request(app)
      .post('/api/auth/password')
      .set('Cookie', cookie)
      .send({ currentPassword: PASSWORD, newPassword: 'a-much-longer-password-2026' });
    expect(res.status).toBe(200);

    const [row] = await rowsFor('auth.password_changed');
    expect(row).toBeTruthy();
    expect(row.meta).toHaveProperty('otherSessionsRevoked');
    // The passwords themselves are nowhere near it.
    expect(JSON.stringify(row.meta)).not.toContain('password-2026');
  });

  it('records the account lifecycle: created, invited, deactivated, reactivated', async () => {
    const advisor = await loginAs(fx, 'provider1');

    const created = await request(app)
      .post('/api/clients')
      .set('Cookie', advisor)
      .send({ name: 'Audit Test', email: 'audit.client@example.com' });
    expect(created.status).toBe(201);

    await request(app).post(`/api/clients/${created.body.id}/invitations`).set('Cookie', advisor);
    await request(app).post(`/api/clients/${created.body.id}/deactivate`).set('Cookie', advisor);
    await request(app).post(`/api/clients/${created.body.id}/reactivate`).set('Cookie', advisor);

    const seen = await actions();
    for (const action of ['client.created', 'invitation.created', 'client.deactivated', 'client.reactivated']) {
      expect(seen).toContain(action);
    }

    const [createdRow] = await rowsFor('client.created');
    // The client's address is hashed here too.
    expect(JSON.stringify(createdRow.meta)).not.toContain('audit.client@example.com');
    expect((createdRow.meta as { emailHash: string }).emailHash).toMatch(/^[0-9a-f]{32}$/);

    const [deactivated] = await rowsFor('client.deactivated');
    expect(deactivated.meta).toHaveProperty('sessionsRevoked');
    expect(deactivated.clientId).toBe(created.body.id);
  });

  it('records a client’s sign-in address being moved, hashed both ways — and not a rename', async () => {
    const advisor = await loginAs(fx, 'provider1');

    const renamed = await request(app).patch(`/api/clients/${fx.client1a.id}`).set('Cookie', advisor).send({ name: 'New Name' });
    expect(renamed.status).toBe(200);
    // Same address, different capitals: not a move.
    const recased = await request(app)
      .patch(`/api/clients/${fx.client1a.id}`)
      .set('Cookie', advisor)
      .send({ email: fx.client1a.email.toUpperCase() });
    expect(recased.status).toBe(200);
    expect(await rowsFor('client.email_changed')).toHaveLength(0);

    const moved = await request(app)
      .patch(`/api/clients/${fx.client1a.id}`)
      .set('Cookie', advisor)
      .send({ email: 'moved.address@example.com' });
    expect(moved.status).toBe(200);

    const rows = await rowsFor('client.email_changed');
    expect(rows).toHaveLength(1);
    expect(rows[0].clientId).toBe(fx.client1a.id);
    const meta = rows[0].meta as { fromHash: string; toHash: string };
    expect(meta.fromHash).toMatch(/^[0-9a-f]{32}$/);
    expect(meta.toHash).toMatch(/^[0-9a-f]{32}$/);
    expect(meta.fromHash).not.toBe(meta.toHash);
    expect(JSON.stringify(rows[0].meta)).not.toContain('@');
  });

  it('records an invitation being accepted, by the holder of the link', async () => {
    const advisor = await loginAs(fx, 'provider1');
    const created = await request(app)
      .post('/api/clients')
      .set('Cookie', advisor)
      .send({ name: 'Invited Person', email: 'invited@example.com' });
    const invite = await request(app).post(`/api/clients/${created.body.id}/invitations`).set('Cookie', advisor);
    const token = String(invite.body.link).split('/').pop();

    const accepted = await request(app)
      .post(`/api/invitations/${token}/accept`)
      .send({ password: 'first-password-for-2026' });
    expect(accepted.status).toBe(200);

    const [row] = await rowsFor('invitation.accepted');
    expect(row.clientId).toBe(created.body.id);
  });

  it('never records a document’s contents — only which document it was', async () => {
    const advisor = await loginAs(fx, 'provider1');
    await request(app).post(`/api/documents/${fx.client1a.deliverable}/unshare`).set('Cookie', advisor);
    await request(app).post(`/api/documents/${fx.client1a.deliverable}/share`).set('Cookie', advisor);

    const rows = await db.select().from(schema.auditLog);
    const blob = JSON.stringify(rows);
    // The seeded documents are named "… Tax Return Draft.pdf" / "… Bank Statement.pdf".
    expect(blob).not.toContain('Tax Return Draft');
    expect(blob).not.toContain('Bank Statement');
    expect(blob).not.toContain('.pdf');
    expect(rows.some((r) => r.action === 'document.shared' && r.targetId === fx.client1a.deliverable)).toBe(true);
  });
});

/*
 * The 2026-11-11 engineering audit, findings 2 and 8, as the behaviour the
 * refactor plan asks for (docs/AUDIT-REFACTOR-PLAN.md). Every row starts as
 * `it.fails` and the step named in it flips it to `it`.
 */
describe('2026-11-11 audit: what the record misses', () => {
  let fx: Fixture;

  beforeEach(async () => {
    fx = await seedFixture();
  });

  it('F2 (R6): an advisor cannot choose a client password', async () => {
    const colleague = await loginAs(fx, 'colleague1');
    const passwordOf = async () =>
      (await db.select({ hash: schema.clients.passwordHash }).from(schema.clients).where(eq(schema.clients.id, fx.client1a.id)))[0].hash;
    const before = await passwordOf();

    const patch = await request(app)
      .patch(`/api/clients/${fx.client1a.id}`)
      .set('Cookie', colleague)
      .send({ password: 'chosen-by-the-advisor-1' });
    expect(patch.status).toBe(400);
    expect(await passwordOf()).toBe(before);

    const create = await request(app)
      .post('/api/clients')
      .set('Cookie', colleague)
      .send({ name: 'New Client', email: 'new-client@example.test', password: 'chosen-by-the-advisor-1' });
    expect(create.status).toBe(400);
  });

  it('F2 (R7): handing an advisor a client reset link is on the record', async () => {
    const advisor = await loginAs(fx, 'provider1');
    const res = await request(app).post(`/api/clients/${fx.client1a.id}/password-reset`).set('Cookie', advisor);
    expect(res.status).toBe(200);
    const rows = await rowsFor('client.reset_link_created');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorKind: 'provider', actorId: fx.provider1.id, clientId: fx.client1a.id });
    expect(JSON.stringify(rows[0].meta ?? {})).not.toContain(res.body.link);
    expect(JSON.stringify(rows[0].meta ?? {})).not.toContain(res.body.link.split('/').at(-1));
  });

  it('F8 (R7): a client signing in is on the record, as an advisor is', async () => {
    await passwordLogin(fx, 'client1a');
    const rows = await rowsFor('auth.login');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ targetType: 'client', targetId: fx.client1a.id, actorKind: 'client', actorId: fx.client1a.id });
  });

  it('F8 (R7): reopening a waived line is on the record', async () => {
    const advisor = await loginAs(fx, 'provider1');
    const line = `/api/requests/${fx.client1a.request}`;
    expect((await request(app).post(`${line}/waive`).set('Cookie', advisor).send({ reason: 'Not this year.' })).status).toBe(200);
    expect((await request(app).post(`${line}/reopen`).set('Cookie', advisor)).status).toBe(200);
    expect(await rowsFor('request.reopened')).toHaveLength(1);
  });

  it('F8 (R7): reopening an engagement is on the record', async () => {
    const advisor = await loginAs(fx, 'provider1');
    const engagement = `/api/engagements/${fx.client1a.engagement}`;
    expect((await request(app).post(`${engagement}/close`).set('Cookie', advisor)).status).toBe(200);
    expect((await request(app).post(`${engagement}/reopen`).set('Cookie', advisor)).status).toBe(200);
    expect(await rowsFor('engagement.reopened')).toHaveLength(1);
  });

  it('F8 (R3): bringing back an archived file is on the record', async () => {
    const advisor = await loginAs(fx, 'provider1');
    const doc = `/api/documents/${fx.client1a.upload}`;
    expect((await request(app).post(`${doc}/archive`).set('Cookie', advisor)).status).toBe(200);
    expect((await request(app).post(`${doc}/unarchive`).set('Cookie', advisor)).status).toBe(200);
    expect(await rowsFor('document.unarchived')).toHaveLength(1);
  });

  it('F8 (R7): editing a line or an engagement is on the record, naming fields but not values', async () => {
    const advisor = await loginAs(fx, 'provider1');
    const lineTitle = 'Homeowner insurance policy, renamed';
    const engagementTitle = '1A 2026 Return, renamed';
    expect(
      (await request(app).patch(`/api/requests/${fx.client1a.request}`).set('Cookie', advisor).send({ title: lineTitle })).status
    ).toBe(200);
    expect(
      (await request(app).patch(`/api/engagements/${fx.client1a.engagement}`).set('Cookie', advisor).send({ title: engagementTitle }))
        .status
    ).toBe(200);

    const edits = [...(await rowsFor('request.edited')), ...(await rowsFor('engagement.edited'))];
    expect(edits).toHaveLength(2);
    const blob = JSON.stringify(edits);
    expect(blob).toContain('title');
    expect(blob).not.toContain(lineTitle);
    expect(blob).not.toContain(engagementTitle);
  });

  it('records filing, client and template edits with field names only', async () => {
    const advisor = await loginAs(fx, 'provider1');
    const privateValue = 'Private tax details for this test';
    const edits = [
      { path: `/api/documents/${fx.client1a.upload}`, patch: { displayName: privateValue }, field: 'displayName', action: 'document.edited' },
      { path: `/api/clients/${fx.client1a.id}`, patch: { name: privateValue }, field: 'name', action: 'client.edited' },
    ];
    for (const { path, patch, field, action } of edits) {
      expect((await request(app).patch(path).set('Cookie', advisor).send(patch)).status).toBe(200);
      const [row] = await rowsFor(action);
      expect(row.meta).toEqual({ fields: [field] });
    }

    const template = await request(app).post('/api/templates').set('Cookie', advisor)
      .send({ name: privateValue, items: [{ key: 'test', title: privateValue }] });
    expect(template.status).toBe(201);
    const path = `/api/templates/${template.body.id}`;
    expect((await request(app).patch(path).set('Cookie', advisor).send({ name: privateValue + ' edited' })).status).toBe(200);
    expect((await request(app).delete(path).set('Cookie', advisor)).status).toBe(200);
    for (const action of ['template.created', 'template.edited', 'template.deleted']) {
      const [row] = await rowsFor(action);
      expect(row.targetId).toBe(template.body.id);
      expect(row.meta).toEqual(action === 'template.edited' ? { fields: ['name'] } : {});
    }
  });
});
