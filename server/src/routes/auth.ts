import { type Request, type Response } from 'express';
import { asyncRouter } from './async-router.js';
import { eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../db/client.js';
import { authenticate, authenticateAnyStage } from '../middleware/auth.js';
import {
  clearSessionCookie,
  findSessionByToken,
  listLiveSessions,
  readSessionToken,
  revokeAllSessions,
  revokeSession,
  toSessionDto,
} from '../auth/sessions.js';
import { hashPassword, isRefusedDemoPassword, passwordSchema, verifyPassword } from '../auth/passwords.js';
import { completePasswordReset, createPasswordReset, findPasswordReset, resetLink, setPassword } from '../auth/resets.js';
import { enqueueEmail } from '../jobs/mail.js';
import { clientMe, openSession, providerMe, type AuthState } from '../auth/signin.js';
import { audit, hashedEmail, ipOf } from '../db/audit.js';
import { looksLikeToken, tokenState } from '../auth/tokens.js';
import { findClientsByEmail, findProviderByEmail, providerEmailIsTaken } from '../auth/email.js';
import { createFirmWithOwner, firmSignOff } from '../db/firms.js';
import { NAME_MAX, loginEmailLimiter, loginIpLimiter, lookupLimiter } from '../security/limits.js';

const router = asyncRouter();

const loginSchema = z.object({
  // Trimmed before it is checked: a pasted address often carries a space.
  email: z.string().trim().email().max(NAME_MAX),
  password: z.string().min(1).max(1024),
  kind: z.enum(['provider', 'client']),
  /* A client's answer to "Which firm?" (F7): the address has an account at more than one. */
  firmId: z.string().uuid().optional(),
});

const INVALID = { error: 'Invalid credentials' };
const DEACTIVATED = { error: 'This account has been deactivated. Contact your advisor.', code: 'deactivated' };
const DEMO_REFUSED = { error: 'This demo password is not allowed here. Ask your administrator to set a real one.', code: 'demo_password' };
/* Not a refusal: the password was right for more than one firm's account. */
const CHOOSE_FIRM = { error: 'You have an account with more than one firm. Which one are you signing in to?', code: 'choose_firm' };

/**
 * Password step. The order matters: the password is checked before any account
 * state is revealed, so a deactivated or demo-password account only learns its
 * status with the right password in hand.
 */
/**
 * One refusal path for every way a sign-in can fail.
 *
 * The answer to the caller is unchanged and deliberately identical — a login
 * form that distinguishes "no such account" from "wrong password" is an account
 * enumerator. The *audit row* records which it was, because the person reading
 * the log later is the firm, and "someone tried an address we have never heard
 * of, forty times" is a different incident from "someone is guessing Sarah's
 * password". The email is hashed: this log must not become a mailing list.
 */
async function refuseLogin(
  req: Request,
  res: Response,
  email: string,
  kind: 'provider' | 'client',
  reason: string,
  targetId: string | null = null,
  body: unknown = INVALID
) {
  await audit({
    action: 'auth.login_failed',
    targetType: kind,
    targetId,
    actorKind: null,
    actorId: null,
    ip: ipOf(req),
    meta: { reason, emailHash: hashedEmail(email), kind },
  });
  return res.status(401).json(body);
}

router.post('/login', loginIpLimiter, loginEmailLimiter, async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid input', issues: parsed.error.issues });
  }
  const { email, password, kind, firmId } = parsed.data;

  if (kind === 'provider') {
    const provider = await findProviderByEmail(email);
    if (!provider) {
      await verifyPassword(password, null);
      return await refuseLogin(req, res, email, kind, 'no_such_account');
    }
    const check = await verifyPassword(password, provider.passwordHash);
    if (!check.ok) return await refuseLogin(req, res, email, kind, 'wrong_password', provider.id);
    if (isRefusedDemoPassword(password)) return await refuseLogin(req, res, email, kind, 'demo_password', provider.id, DEMO_REFUSED);
    if (provider.deactivatedAt) return await refuseLogin(req, res, email, kind, 'deactivated', provider.id, DEACTIVATED);
    if (check.needsRehash) {
      await db.update(schema.providers).set({ passwordHash: await hashPassword(password) }).where(eq(schema.providers.id, provider.id));
    }

    const stage = await openSession(req, res, 'provider', provider.id);
    await audit({
      action: 'auth.login',
      targetType: 'provider',
      targetId: provider.id,
      actorKind: 'provider',
      actorId: provider.id,
      ip: ipOf(req),
      meta: { stage },
    });
    const me = await providerMe(provider.id);
    if (!me) return res.status(404).json({ error: 'Not found' });
    const state: AuthState = { stage, me };
    return res.json(state);
  } else {
    /* One address can be a client of several firms (F7). The password decides
       which account it opens; only when it opens more than one is the person
       asked which firm, and then only the firms it opened are named. */
    const candidates = await findClientsByEmail(email, firmId);
    if (candidates.length === 0) {
      await verifyPassword(password, null);
      return await refuseLogin(req, res, email, kind, 'no_such_account');
    }
    const opened: { client: (typeof candidates)[number]; needsRehash: boolean }[] = [];
    for (const candidate of candidates) {
      const tried = await verifyPassword(password, candidate.passwordHash);
      if (tried.ok) opened.push({ client: candidate, needsRehash: tried.needsRehash });
    }
    if (opened.length === 0) {
      return await refuseLogin(req, res, email, kind, 'wrong_password', candidates.length === 1 ? candidates[0].id : null);
    }
    if (opened.length > 1) {
      const firms = await db
        .select({ id: schema.firms.id, name: schema.firms.name })
        .from(schema.firms)
        .where(inArray(schema.firms.id, opened.map((o) => o.client.firmId)))
        .orderBy(schema.firms.name);
      return res.status(409).json({ ...CHOOSE_FIRM, firms });
    }
    const { client, needsRehash } = opened[0];
    if (isRefusedDemoPassword(password)) return await refuseLogin(req, res, email, kind, 'demo_password', client.id, DEMO_REFUSED);
    if (client.deactivatedAt) return await refuseLogin(req, res, email, kind, 'deactivated', client.id, DEACTIVATED);
    if (needsRehash) {
      await db.update(schema.clients).set({ passwordHash: await hashPassword(password) }).where(eq(schema.clients.id, client.id));
    }

    const stage = await openSession(req, res, 'client', client.id);
    await audit({
      action: 'auth.login',
      targetType: 'client',
      targetId: client.id,
      clientId: client.id,
      actorKind: 'client',
      actorId: client.id,
      ip: ipOf(req),
      meta: { stage },
    });
    const me = await clientMe(client.id);
    if (!me) return res.status(404).json({ error: 'Not found' });
    const state: AuthState = { stage, me };
    return res.json(state);
  }
});

const signupSchema = z.object({
  name: z.string().min(1).max(NAME_MAX),
  email: z.string().email().max(NAME_MAX),
  password: passwordSchema,
  firmName: z.string().max(NAME_MAX).optional(),
});

/* Self-service advisor signup is off unless explicitly enabled; the pilot
   provisions advisors with `npm run admin -- create-advisor`. Read at request
   time so tests can toggle it. */
router.post('/signup-provider', async (req, res) => {
  if (process.env.ALLOW_PROVIDER_SIGNUP !== 'true') {
    return res.status(403).json({ error: 'Advisor signup is disabled. Ask your administrator to create the account.' });
  }
  const parsed = signupSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid input', issues: parsed.error.issues });
  }
  const { name, email, password, firmName } = parsed.data;

  if (await providerEmailIsTaken(email)) return res.status(409).json({ error: 'Email already registered' });

  const passwordHash = await hashPassword(password);
  const provider = await createFirmWithOwner(
    { name, email, passwordHash, firmName, passwordChangedAt: new Date() },
    { ip: ipOf(req) }
  );

  const stage = await openSession(req, res, 'provider', provider.id);
  const me = await providerMe(provider.id);
  if (!me) return res.status(404).json({ error: 'Not found' });
  const state: AuthState = { stage, me };
  res.status(201).json(state);
});

/* Logout revokes the current session row; an anonymous logout is a no-op that
   still clears the cookie, so a stale browser tab can always "sign out". */
router.post('/logout', async (req, res) => {
  const token = readSessionToken(req);
  if (token) {
    const session = await findSessionByToken(token);
    if (session) {
      await revokeSession(session.id);
      await audit({
        action: 'auth.logout',
        targetType: session.userKind,
        targetId: session.userId,
        actorKind: session.userKind,
        actorId: session.userId,
        ip: ipOf(req),
      });
    }
  }
  clearSessionCookie(res);
  res.json({ ok: true });
});

/* Sign out everywhere: every session of the caller, including this one. */
router.post('/logout-all', authenticate, async (req, res) => {
  const auth = req.auth!;
  const revoked = await revokeAllSessions(auth.kind, auth.sub);
  await audit({
    action: 'session.revoked',
    targetType: auth.kind,
    targetId: auth.sub,
    actorKind: auth.kind,
    actorId: auth.sub,
    ip: ipOf(req),
    meta: { revoked, reason: 'signed out everywhere' },
  });
  clearSessionCookie(res);
  res.json({ ok: true, revoked });
});

/* Live sessions of the caller (for the security card); `current` marks this one. */
router.get('/sessions', authenticate, async (req, res) => {
  const auth = req.auth!;
  const rows = await listLiveSessions(auth.kind, auth.sub);
  res.json(rows.map((s) => toSessionDto(s, req.session?.id)));
});

/* Who am I and where does this session stand. Reachable in every stage so a
   reload during the second step lands back on the right screen. */
router.get('/me', authenticateAnyStage, async (req, res) => {
  const auth = req.auth!;
  const me = auth.kind === 'provider' ? await providerMe(auth.sub) : await clientMe(auth.sub);
  if (!me) return res.status(404).json({ error: 'Not found' });
  const state: AuthState = { stage: req.session!.stage, me };
  res.json(state);
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(1024),
  newPassword: passwordSchema,
});

/* Change the password while signed in. Every other session ends; this one stays.
   A wrong current password is 400, not 401 — the session itself is fine. */
router.post('/password', authenticate, async (req, res) => {
  const parsed = changePasswordSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid input', issues: parsed.error.issues });
  const auth = req.auth!;
  const { currentPassword, newPassword } = parsed.data;

  const hash =
    auth.kind === 'provider'
      ? (await db.select({ h: schema.providers.passwordHash }).from(schema.providers).where(eq(schema.providers.id, auth.sub)))[0]?.h ?? null
      : (await db.select({ h: schema.clients.passwordHash }).from(schema.clients).where(eq(schema.clients.id, auth.sub)))[0]?.h ?? null;
  const check = await verifyPassword(currentPassword, hash);
  if (!check.ok) return res.status(400).json({ error: 'The current password is not right.', code: 'wrong_password' });
  if (isRefusedDemoPassword(newPassword)) return res.status(400).json(DEMO_REFUSED);

  await setPassword(auth.kind, auth.sub, newPassword);
  const revoked = await revokeAllSessions(auth.kind, auth.sub, { exceptId: req.session!.id });
  await audit({
    action: 'auth.password_changed',
    targetType: auth.kind,
    targetId: auth.sub,
    actorKind: auth.kind,
    actorId: auth.sub,
    ip: ipOf(req),
    meta: { otherSessionsRevoked: revoked },
  });
  res.json({ ok: true, revoked });
});

const resetRequestSchema = z.object({
  email: z.string().trim().email().max(NAME_MAX),
  kind: z.enum(['provider', 'client']),
});

/* Always 202: the answer never says whether the account exists, so the response
   is identical whether or not a row (and an email) was created. This is the one
   reset path with no copy-link — without SMTP the advisor or the admin CLI still
   has to hand the link over, which is why `emailQueued` is never leaked here. */
router.post('/password-reset/request', lookupLimiter, async (req, res) => {
  const parsed = resetRequestSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid input', issues: parsed.error.issues });
  const { email, kind } = parsed.data;

  if (kind === 'provider') {
    const p = await findProviderByEmail(email);
    if (p && !p.deactivatedAt && p.passwordHash) {
      const { token } = await createPasswordReset('provider', p.id, undefined, {
        action: 'auth.reset_link_created', targetType: 'provider', targetId: p.id, ip: ipOf(req),
      });
      await enqueueEmail({ template: 'password_reset', to: p.email, link: resetLink(token), firmName: await firmSignOff(p.firmId) });
    }
  } else {
    /* One link per firm the address is a client of (F7), each signed by its
       firm, so the person can tell which account each one resets. */
    for (const c of await findClientsByEmail(email)) {
      if (c.deactivatedAt || !c.passwordHash) continue;
      const { token } = await createPasswordReset('client', c.id, undefined, {
        action: 'auth.reset_link_created', targetType: 'client', targetId: c.id, clientId: c.id, ip: ipOf(req),
      });
      await enqueueEmail({ template: 'password_reset', to: c.email, link: resetLink(token), firmName: await firmSignOff(c.firmId) });
    }
  }
  res.status(202).json({ ok: true });
});

const resetConfirmSchema = z.object({
  token: z.string().min(1).max(128),
  password: passwordSchema,
});

const RESET_STATE_ERRORS = {
  missing: { error: 'This reset link is not valid.', code: 'invalid_token' },
  used: { error: 'This reset link was already used. Ask for a new one.', code: 'used' },
  expired: { error: 'This reset link has expired. Ask for a new one.', code: 'expired' },
} as const;

/* Completing a reset sets the password and ends every session; the user signs in again (with MFA). */
router.post('/password-reset/confirm', lookupLimiter, async (req, res) => {
  const parsed = resetConfirmSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid input', issues: parsed.error.issues });
  const { token, password } = parsed.data;

  const reset = looksLikeToken(token) ? await findPasswordReset(token) : null;
  const state = tokenState(reset);
  if (state !== 'ok' || !reset) return res.status(400).json(RESET_STATE_ERRORS[state === 'ok' ? 'missing' : state]);
  if (isRefusedDemoPassword(password)) return res.status(400).json(DEMO_REFUSED);

  await completePasswordReset(reset, password);
  // The actor is whoever held the link; the account is what the firm needs to see.
  await audit({
    action: 'auth.password_reset',
    targetType: reset.userKind,
    targetId: reset.userId,
    actorKind: reset.userKind,
    actorId: reset.userId,
    ip: ipOf(req),
    meta: { viaLink: true },
  });
  res.json({ ok: true });
});

export default router;
