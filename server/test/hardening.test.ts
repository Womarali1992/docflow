/**
 * The hardening release's failing tests (H0).
 *
 * An independent audit on 2026-09-07 reproduced eleven defects at `705cdbd` and
 * wrote probes for them (`docs/audit/`). Those probes assert the **defects** —
 * they pass because the bug is there, and they would start failing the moment
 * it was fixed, which is exactly backwards for a suite that has to keep working
 * afterwards.
 *
 * So this file is the live form of that evidence, and it asserts the **correct**
 * behaviour instead. Every row starts as `it.fails(...)`: vitest runs it, expects
 * it to throw, and fails the suite if it ever passes. Each fix commit flips its
 * own rows to `it(...)` in the same commit. When this file has no `it.fails`
 * left, the release is done — that is the definition in the plan, and it is
 * checkable rather than asserted.
 *
 * The same pattern as the pilot's C0.1 → C0.2 authorization hotfix. A row's name
 * carries its finding (F2, F3 …) so a failure points straight at the design
 * note in the plan.
 *
 * Nothing here is a probe: no scratch schema, no separate runner. It uses the
 * ordinary fixtures, the ordinary app and the ordinary test database.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { db, pool, schema } from '../src/db/client.js';
import type { Document, Job, ScanStatus } from '../src/db/schema.js';
import { consumeTotp, getMfa } from '../src/auth/mfa.js';
import { recordNewVersion, type NewVersionResult } from '../src/workflow/versions.js';
import { scanRetryJob } from '../src/jobs/handlers/scan_retry.js';
import { ensureKeyDir, newStorageKey } from '../src/files/store.js';
import { FIXTURES } from './fixtures.js';
import {
  app,
  fakeClamd,
  loginAs,
  request,
  seedFixture,
  totpCode,
  type Fixture,
} from './helpers.js';

/** The document row behind a fixture id, as `recordNewVersion` wants it. */
async function documentRow(id: string): Promise<Document> {
  const [row] = await db.select().from(schema.documents).where(eq(schema.documents.id, id));
  return row;
}

/** A version with real bytes on disk, so a re-scan has something to read. */
async function addVersion(document: Document, scanStatus: ScanStatus): Promise<NewVersionResult> {
  const storageKey = newStorageKey(new Date(), 'pdf');
  fs.writeFileSync(ensureKeyDir(storageKey), FIXTURES.pdf.bytes);
  return recordNewVersion({
    document,
    originalFilename: 'hardening.pdf',
    mimeType: 'application/pdf',
    sizeBytes: FIXTURES.pdf.bytes.length,
    sha256: 'a'.repeat(64),
    storageKey,
    uploadedByKind: 'client',
    uploadedById: document.clientId,
    scanStatus,
  });
}

/** The versions of a document, oldest first. */
function versionsOf(documentId: string) {
  return db
    .select()
    .from(schema.documentVersions)
    .where(eq(schema.documentVersions.documentId, documentId))
    .orderBy(asc(schema.documentVersions.versionNo));
}

/** Long enough that "still running" means blocked rather than merely slow. */
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Enough of a job row for a handler that only reads `id` and `payload`. */
function retryJob(versionId: string): Job {
  return {
    id: randomUUID(),
    type: 'scan_retry',
    payload: { versionId },
    runAt: new Date(),
    attempts: 1,
    maxAttempts: 30,
    lockedAt: new Date(),
    lockedBy: 'hardening-test',
    lastError: null,
    doneAt: null,
    dedupeKey: null,
    createdAt: new Date(),
  };
}

/** Every `.ts` file under `server/src`, for the invariant-16 sweep. */
function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.isFile() && entry.name.endsWith('.ts') ? [full] : [];
  });
}

/**
 * A *different* PDF. Byte-identical content re-sent against the same current
 * version is answered 200 `unchanged` (H3), which is the right answer to a
 * re-send and the wrong shape for a row that means to add a second file.
 */
const REVISED_PDF = Buffer.concat([Buffer.from(FIXTURES.pdf.bytes), Buffer.from('\n% revised\n')]);

describe('hardening', () => {
  let fx: Fixture;
  let clamd: ReturnType<typeof fakeClamd> | null = null;
  const original = { host: process.env.CLAMD_HOST, port: process.env.CLAMD_PORT, required: process.env.SCAN_REQUIRED };

  beforeEach(async () => {
    fx = await seedFixture();
  });

  afterEach(async () => {
    await clamd?.stop();
    clamd = null;
    process.env.CLAMD_HOST = original.host;
    process.env.CLAMD_PORT = original.port;
    process.env.SCAN_REQUIRED = original.required;
  });

  /** A scanner that says OK, for the paths that only exist once one answers. */
  async function scannerSaysClean() {
    clamd = fakeClamd('clean');
    const port = await clamd.start();
    process.env.CLAMD_HOST = '127.0.0.1';
    process.env.CLAMD_PORT = String(port);
    process.env.SCAN_REQUIRED = 'true';
  }

  /* ------------------------------------------------------------------ F2 */

  /**
   * `consumeTotp` read the row, decided, then updated by id. Two verifications
   * holding the same row both decided "not used yet" and both won — a stolen
   * code was usable for as long as its 30-second step lasted. The existing
   * replay test passed because it is sequential.
   *
   * FIXED by H1 (2.2): one conditional UPDATE … RETURNING, so the row lock
   * decides which caller was first rather than a stale in-memory copy.
   */
  it('F2: one authenticator code signs in exactly once, even used twice at once', async () => {
    const mfa = await getMfa('client', fx.client1a.id);
    const code = totpCode();

    const results = await Promise.all([consumeTotp(mfa!, code), consumeTotp(mfa!, code)]);

    expect(results.filter((r) => r === 'ok')).toHaveLength(1);
    expect(results.filter((r) => r === 'reused')).toHaveLength(1);
  });

  /* ------------------------------------------------------------------ F3 */

  /**
   * `recordNewVersion` allocates `MAX(version_no) + 1` inside a transaction that
   * holds no lock, so concurrent uploads compute the same number and the unique
   * index turns the loser into a 23505 — which the upload pipeline reports as a
   * 500 to a client whose file was perfectly fine. The audit measured 4 of 8.
   *
   * Fixed by H2 (2.3): lock the document, then allocate.
   */
  it('F3: eight versions recorded at once each get their own number', async () => {
    const document = await documentRow(fx.client1a.upload);

    const results = await Promise.allSettled(Array.from({ length: 8 }, () => addVersion(document, 'pending')));

    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    // The fixture already carries version 1, so eight more is 1…9 with no gaps.
    expect((await versionsOf(document.id)).map((v) => v.versionNo)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  /**
   * `documentForRequest` was select-then-insert with no lock and no unique
   * index, so four uploads answering the same empty request raced twice over:
   * once for the document row, and again for the version number. The audit saw
   * two 500s. H2 (2.3) fixed it by locking the request row for the first upload.
   *
   * **H5 changed the shape this asserts, on purpose.** A request holds several
   * attachments now, so four uploads are four attachments rather than four
   * versions of one document — and creating a fresh row per upload cannot race
   * with itself, which is why the request lock is gone. What F3 was actually
   * about is unchanged and still asserted here: no upload becomes a 500 because
   * it lost a race, and no two versions of one document collide on a number.
   * The deterministic sibling below still holds the document lock and proves the
   * version-number allocation waits for it.
   */
  it('F3: four uploads answering one empty request each make their own attachment', async () => {
    const client = await loginAs(fx, 'client1a');
    const [created] = await db
      .insert(schema.requests)
      .values({
        firmId: fx.client1a.firmId,
        clientId: fx.client1a.id,
        engagementId: fx.client1a.engagement,
        title: 'Concurrent first upload',
        category: 'Documents',
        required: true,
        status: 'requested',
        sortOrder: 1,
      })
      .returning({ id: schema.requests.id });

    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        request(app)
          .post(`/api/requests/${created.id}/uploads`)
          .set('Cookie', client)
          .attach('file', Buffer.from(FIXTURES.pdf.bytes), { filename: FIXTURES.pdf.name })
      )
    );

    // 201 published, 202 stored and being checked. Never a 500: the client's
    // file was fine, and losing a race is not their problem.
    expect(results.map((r) => r.status).filter((s) => s !== 201 && s !== 202)).toEqual([]);

    const documents = await db.select().from(schema.documents).where(eq(schema.documents.requestId, created.id));
    expect(documents).toHaveLength(4);
    // One version each, and every one of them is version 1 — the numbers cannot
    // collide because no two of these uploads share a document.
    for (const document of documents) {
      const versions = await versionsOf(document.id);
      expect(versions).toHaveLength(1);
      expect(versions[0].versionNo).toBe(1);
    }
    // And the checklist line reads as four attachments, not one file sent four times.
    const advisor = await loginAs(fx, 'provider1');
    const seen = await request(app).get(`/api/requests/${created.id}`).set('Cookie', advisor);
    expect(seen.body.attachmentCount).toBe(4);
  });

  /**
   * The same defect, proved deterministically rather than by racing: with the
   * document held by another connection, a version insert must *wait* for the
   * lock instead of computing its number beside it. This is the pattern every
   * other overlap test in this program follows — hold, prove it blocks,
   * release, prove the order.
   */
  it('F3: a version insert waits for the document lock rather than racing it', async () => {
    const document = await documentRow(fx.client1a.upload);
    const holder = await pool.connect();

    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM documents WHERE id = $1 FOR UPDATE', [document.id]);

      const pending = addVersion(document, 'pending');
      const raced = await Promise.race([pending.then(() => 'finished' as const), sleep(300).then(() => 'blocked' as const)]);
      expect(raced).toBe('blocked');

      await holder.query('COMMIT');
      // The fixture already carries version 1, so the one that waited is 2.
      expect((await pending).version.versionNo).toBe(2);
    } finally {
      holder.release();
    }
  });

  /* ------------------------------------------------------------------ F4 */

  /**
   * A version that scanned late repoints `currentVersionId` at itself with no
   * comparison, so a slow scan of version 6 undoes the already-published version
   * 7: the advisor's screen silently goes back in time.
   *
   * Fixed by H2 (2.3): `publishVersion` never moves the pointer backwards; a
   * late arrival that is not the newest is superseded on the spot.
   */
  it('F4: an older version scanning clean late does not become current again', async () => {
    await scannerSaysClean();
    const document = await documentRow(fx.client1a.upload);
    const older = await addVersion(document, 'pending');
    const newer = await addVersion(document, 'clean');

    await scanRetryJob(retryJob(older.version.id));

    const after = await documentRow(document.id);
    expect(after.currentVersionId).toBe(newer.version.id);
    const [refreshed] = await versionsOf(document.id).then((rows) => rows.filter((v) => v.id === older.version.id));
    // Clean, recorded, and explicitly out of the way rather than silently newest.
    expect(refreshed.scanStatus).toBe('clean');
    expect(refreshed.supersededAt).not.toBeNull();
  });

  /**
   * The clean branch of `scan_retry` skips the request transition when the
   * request is `accepted`, so a replacement file that arrives during a scanner
   * outage publishes without ever reaching the advisor: the checklist still says
   * accepted, and nobody looked at the new document.
   *
   * Fixed by H2 (2.3): publication reopens acceptance wherever it happens.
   */
  it('F4: a replacement that scans clean puts an accepted request back in front of the advisor', async () => {
    await scannerSaysClean();
    const document = await documentRow(fx.client1a.request);
    await addVersion(document, 'clean');
    await db
      .update(schema.requests)
      .set({ status: 'accepted' })
      .where(eq(schema.requests.id, fx.client1a.request));
    const replacement = await addVersion(await documentRow(document.id), 'pending');

    await scanRetryJob(retryJob(replacement.version.id));

    const [after] = await db.select().from(schema.requests).where(eq(schema.requests.id, fx.client1a.request));
    expect(after.status).toBe('submitted');
  });

  /* ------------------------------------------------------------------ F5 */

  /**
   * Accept only checks that the version belongs to the request, so an advisor
   * reviewing version 1 while version 2 lands accepts a file they never opened —
   * with a 200 and no hint that anything moved.
   *
   * Fixed by H2 (2.3): the decision must name the current clean version, or it
   * is 409 `stale_version` and the workspace offers Refresh.
   */
  it('F5: accepting a version that is no longer current is refused', async () => {
    const document = await documentRow(fx.client1a.request);
    const first = await addVersion(document, 'clean');
    await addVersion(await documentRow(document.id), 'clean');
    const advisor = await loginAs(fx, 'provider1');

    const res = await request(app)
      .post(`/api/requests/${fx.client1a.request}/accept`)
      .set('Cookie', advisor)
      .send({ versionId: first.version.id });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('stale_version');
    const [after] = await db.select().from(schema.requests).where(eq(schema.requests.id, fx.client1a.request));
    expect(after.status).toBe('submitted');
  });

  /**
   * Worse: nothing requires the named version to have been scanned. A request
   * whose newest file is still `pending` — stored, unreadable, unscanned — can
   * be accepted, and the review row points at bytes nobody has ever seen.
   *
   * Fixed by H2 (2.3): the version must be the current, clean, published one.
   */
  it('F5: accepting a version that has not been scanned is refused', async () => {
    const document = await documentRow(fx.client1a.request);
    await addVersion(document, 'clean');
    const pending = await addVersion(await documentRow(document.id), 'pending');
    const advisor = await loginAs(fx, 'provider1');

    const res = await request(app)
      .post(`/api/requests/${fx.client1a.request}/accept`)
      .set('Cookie', advisor)
      .send({ versionId: pending.version.id });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('stale_version');
  });

  /**
   * And the case the audit did not write a probe for, which the fix implies: a
   * decision that names nothing at all used to fall back to whatever was
   * current at the moment the request reached the server. That is the same bug
   * wearing a default — the advisor still never said which file they read.
   *
   * Fixed by H2 (2.3): `versionId` is required whenever a document exists.
   */
  it('F5: a decision that names no version at all is refused', async () => {
    const document = await documentRow(fx.client1a.request);
    await addVersion(document, 'clean');
    const advisor = await loginAs(fx, 'provider1');

    const res = await request(app)
      .post(`/api/requests/${fx.client1a.request}/accept`)
      .set('Cookie', advisor)
      .send({});

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('version_required');
    const [after] = await db.select().from(schema.requests).where(eq(schema.requests.id, fx.client1a.request));
    expect(after.status).toBe('submitted');
  });

  /* ----------------------------------------------------------------- F11 */

  /**
   * `finish()` creates the document row before the pipeline validates anything,
   * so every refused upload — wrong type, spoofed extension, encrypted — leaves
   * an empty document behind. The client sees a rejection; the advisor sees a
   * document with no file in it.
   *
   * Fixed by H3 (2.4): validate and scan first, then create; the version row,
   * its scan job and its audit line commit together or not at all.
   */
  it('F11: a refused upload leaves no document row behind', async () => {
    const client = await loginAs(fx, 'client1a');
    const before = (await db.select().from(schema.documents)).length;

    const res = await request(app)
      .post(`/api/engagements/${fx.client1a.engagement}/uploads`)
      .set('Cookie', client)
      // PNG bytes wearing a .pdf name: refused by the sniffer, after the row exists.
      .attach('file', Buffer.from(FIXTURES.spoofPdf.bytes), { filename: FIXTURES.spoofPdf.name });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('type_mismatch');
    expect((await db.select().from(schema.documents)).length).toBe(before);
  });
  /* -------------------------------------------------- H3: idempotency */

  /**
   * A phone on a train sends 20 MB, the connection drops between the server's
   * commit and the client's `onload`, and the app sends it again. Without an id
   * for the send that is a second version, and the advisor ends up reviewing
   * the client's signal strength.
   */
  it('H3: a retry with the same X-Upload-Id answers the original send', async () => {
    const client = await loginAs(fx, 'client1a');
    const uploadId = randomUUID();
    const send = () =>
      request(app)
        .post(`/api/engagements/${fx.client1a.engagement}/uploads`)
        .set('Cookie', client)
        .set('X-Upload-Id', uploadId)
        .attach('file', Buffer.from(FIXTURES.pdf.bytes), { filename: FIXTURES.pdf.name });

    const first = await send();
    expect([201, 202]).toContain(first.status);

    const retry = await send();
    expect(retry.status).toBe(200);
    expect(retry.body.code).toBe('duplicate_upload');
    expect(retry.body.version.id).toBe(first.body.version.id);

    // One version, and one document - not two of either.
    expect(await versionsOf(first.body.document.id)).toHaveLength(1);
  });

  /**
   * Two identical retries in flight at once: one of them loses the partial
   * unique index on `upload_id` and has to read the winner's answer rather than
   * turning a 23505 into a 500.
   */
  it('H3: two concurrent retries of one send still make one version', async () => {
    const client = await loginAs(fx, 'client1a');
    const uploadId = randomUUID();
    const send = () =>
      request(app)
        .post(`/api/engagements/${fx.client1a.engagement}/uploads`)
        .set('Cookie', client)
        .set('X-Upload-Id', uploadId)
        .attach('file', Buffer.from(FIXTURES.pdf.bytes), { filename: FIXTURES.pdf.name });

    const results = await Promise.all([send(), send()]);

    expect(results.map((r) => r.status).filter((status) => status >= 400)).toEqual([]);
    expect(new Set(results.map((r) => r.body.version.id as string)).size).toBe(1);
    const rows = await db
      .select()
      .from(schema.documentVersions)
      .where(eq(schema.documentVersions.uploadId, uploadId));
    expect(rows).toHaveLength(1);
  });

  /**
   * The header must not become a way to ask "does this upload id exist?" - a
   * version belonging to someone else reads exactly as if there were none, and
   * the upload proceeds normally.
   */
  it('H3: an upload id belonging to another client behaves as if it were absent', async () => {
    const mine = await loginAs(fx, 'client1a');
    const theirs = await loginAs(fx, 'client2a');
    const uploadId = randomUUID();

    const first = await request(app)
      .post(`/api/engagements/${fx.client2a.engagement}/uploads`)
      .set('Cookie', theirs)
      .set('X-Upload-Id', uploadId)
      .attach('file', Buffer.from(FIXTURES.pdf.bytes), { filename: FIXTURES.pdf.name });
    expect([201, 202]).toContain(first.status);

    const second = await request(app)
      .post(`/api/engagements/${fx.client1a.engagement}/uploads`)
      .set('Cookie', mine)
      .set('X-Upload-Id', uploadId)
      .attach('file', Buffer.from(FIXTURES.png.bytes), { filename: FIXTURES.png.name });

    // Not a replay of someone else's answer, and not a refusal confirming it exists.
    expect([201, 202]).toContain(second.status);
    expect(second.body.code).not.toBe('duplicate_upload');
    expect(second.body.document.id).not.toBe(first.body.document.id);
  });

  /* ------------------------------------------------ H3: unchanged bytes */

  /**
   * Re-sending the identical file - a client who is not sure the first one went
   * through, and has no upload id because the page was reloaded - should not
   * reopen a review the advisor has already finished.
   */
  it('H3: the same bytes against the current version answer unchanged', async () => {
    await scannerSaysClean();
    const client = await loginAs(fx, 'client1a');
    const url = `/api/documents/${fx.client1a.upload}/versions`;

    const first = await request(app)
      .post(url)
      .set('Cookie', client)
      .attach('file', Buffer.from(FIXTURES.pdf.bytes), { filename: FIXTURES.pdf.name });
    expect(first.status).toBe(201);
    const before = (await versionsOf(fx.client1a.upload)).length;

    const again = await request(app)
      .post(url)
      .set('Cookie', client)
      .attach('file', Buffer.from(FIXTURES.pdf.bytes), { filename: FIXTURES.pdf.name });

    expect(again.status).toBe(200);
    expect(again.body.code).toBe('unchanged');
    expect(again.body.version.id).toBe(first.body.version.id);
    expect(await versionsOf(fx.client1a.upload)).toHaveLength(before);
  });

  /* -------------------------------------------------------- H3: quota */

  /**
   * One client's phone must not be able to fill the volume that holds
   * everyone's documents, the database and the backups. The refusal happens
   * before a byte is staged, and says what the limit is.
   */
  it('H3: a client over their storage quota is refused before anything is stored', async () => {
    const client = await loginAs(fx, 'client1a');
    const original = process.env.MAX_CLIENT_STORAGE_BYTES;
    process.env.MAX_CLIENT_STORAGE_BYTES = '1';
    try {
      const res = await request(app)
        .post(`/api/engagements/${fx.client1a.engagement}/uploads`)
        .set('Cookie', client)
        .attach('file', Buffer.from(FIXTURES.pdf.bytes), { filename: FIXTURES.pdf.name });

      expect(res.status).toBe(413);
      expect(res.body.code).toBe('quota_exceeded');
      expect(res.body.error).toMatch(/storage/i);
    } finally {
      if (original === undefined) delete process.env.MAX_CLIENT_STORAGE_BYTES;
      else process.env.MAX_CLIENT_STORAGE_BYTES = original;
    }
  });

  /** The advisor is the one who would have to clear the space; the ceiling is not theirs. */
  it('H3: an advisor is not held to a client storage quota', async () => {
    const advisor = await loginAs(fx, 'provider1');
    const original = process.env.MAX_CLIENT_STORAGE_BYTES;
    process.env.MAX_CLIENT_STORAGE_BYTES = '1';
    try {
      const res = await request(app)
        .post(`/api/engagements/${fx.client1a.engagement}/uploads`)
        .set('Cookie', advisor)
        .attach('file', Buffer.from(FIXTURES.pdf.bytes), { filename: FIXTURES.pdf.name });

      expect([201, 202]).toContain(res.status);
    } finally {
      if (original === undefined) delete process.env.MAX_CLIENT_STORAGE_BYTES;
      else process.env.MAX_CLIENT_STORAGE_BYTES = original;
    }
  });

  /* ------------------------------------------------- H3: one transaction */

  /**
   * A version nobody has scanned, the job that will scan it and the line that
   * records it are one fact. Before H3 they were three statements with two gaps
   * in between, and a crash in either gap left a stored file that nothing would
   * ever look at again.
   */
  it('H3: an unscanned version, its retry job and its audit line arrive together', async () => {
    const client = await loginAs(fx, 'client1a');

    const res = await request(app)
      .post(`/api/engagements/${fx.client1a.engagement}/uploads`)
      .set('Cookie', client)
      .attach('file', Buffer.from(FIXTURES.pdf.bytes), { filename: FIXTURES.pdf.name });

    // No scanner is configured for this row, so it is the 202 path.
    expect(res.status).toBe(202);
    const versionId = res.body.version.id as string;

    const jobs = await db.select().from(schema.jobs).where(eq(schema.jobs.dedupeKey, `scan_retry:${versionId}`));
    expect(jobs).toHaveLength(1);

    const lines = await db.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, versionId));
    expect(lines.map((l) => l.action)).toContain('document.received');
  });

  /* ------------------------------------------------- invariant 16 (H2) */

  /**
   * The fix is only a fix while it stays the only path. `publishVersion` and
   * `quarantineVersion` own `published_at`, `superseded_at` and
   * `current_version_id`; a second writer anywhere else is how F4 happened in
   * the first place, so the tree is swept rather than trusted.
   *
   * This looks at the object handed to `.set(...)` or `.values(...)` — the
   * write form. Reading those columns, and serializing them, is everyone's
   * business.
   */

  /* ------------------------------------------------ H5: several attachments */

  /**
   * Six receipts are six files. Until H5 the second upload against a checklist
   * line silently became version 2 of the first — the client's second receipt
   * *replaced* their first one, and nothing on either screen said so.
   */
  it('H5: two files answering one request become two attachments, not two versions', async () => {
    await scannerSaysClean();
    const client = await loginAs(fx, 'client1a');
    const target = fx.client1a.request;

    const first = await request(app)
      .post(`/api/requests/${target}/uploads`)
      .set('Cookie', client)
      .attach('file', Buffer.from(FIXTURES.pdf.bytes), { filename: 'january.pdf' });
    const second = await request(app)
      .post(`/api/requests/${target}/uploads`)
      .set('Cookie', client)
      .attach('file', REVISED_PDF, { filename: 'february.pdf' });

    expect([first.status, second.status]).toEqual([201, 201]);
    expect(second.body.document.id).not.toBe(first.body.document.id);
    expect(first.body.version.versionNo).toBe(1);
    expect(second.body.version.versionNo).toBe(1);

    const advisor = await loginAs(fx, 'provider1');
    const seen = await request(app).get(`/api/requests/${target}`).set('Cookie', advisor);
    expect(seen.body.attachmentCount).toBe(2);
    // Named after the files, in the order they arrived.
    expect(seen.body.attachments.map((a: { displayName: string }) => a.displayName)).toEqual([
      'january.pdf',
      'february.pdf',
    ]);
  });

  /**
   * Replacing is now something the client says rather than something that
   * happens to them: `X-Replace-Document` names which attachment the new bytes
   * are a better copy of.
   */
  it('H5: X-Replace-Document makes the bytes a new version of the attachment it names', async () => {
    await scannerSaysClean();
    const client = await loginAs(fx, 'client1a');
    const target = fx.client1a.request;

    const first = await request(app)
      .post(`/api/requests/${target}/uploads`)
      .set('Cookie', client)
      .attach('file', Buffer.from(FIXTURES.pdf.bytes), { filename: 'january.pdf' });
    const documentId = first.body.document.id as string;

    const replaced = await request(app)
      .post(`/api/requests/${target}/uploads`)
      .set('Cookie', client)
      .set('X-Replace-Document', documentId)
      .attach('file', REVISED_PDF, { filename: 'january-corrected.pdf' });

    expect([201, 202]).toContain(replaced.status);
    expect(replaced.body.document.id).toBe(documentId);
    expect(replaced.body.version.versionNo).toBe(2);

    const advisor = await loginAs(fx, 'provider1');
    const seen = await request(app).get(`/api/requests/${target}`).set('Cookie', advisor);
    expect(seen.body.attachmentCount).toBe(1);
    expect(seen.body.attachments[0].currentVersion.versionNo).toBe(2);
  });

  /**
   * The header is a document id, so it is also a way to point at someone else's
   * file. It is resolved through `findDocument` before staging: an id the
   * caller cannot see is refused in the same words as plain nonsense, and the
   * bytes never reach the disk.
   */
  it('H5: a replacement aimed at a document the caller cannot see is refused', async () => {
    const client = await loginAs(fx, 'client1a');

    for (const bad of [fx.client1b.upload, fx.client1a.deliverable, 'not-a-uuid']) {
      const res = await request(app)
        .post(`/api/requests/${fx.client1a.request}/uploads`)
        .set('Cookie', client)
        .set('X-Replace-Document', bad)
        .attach('file', Buffer.from(FIXTURES.pdf.bytes), { filename: 'january.pdf' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('bad_replace_target');
    }
  });

  /**
   * Invariant 19, widened: a decision names everything it decides. Accepting a
   * line that holds two attachments while naming one of them is a decision
   * about a request the advisor has not finished reading.
   */
  it('H5: a decision must name every attachment, and gets the current set back when it does not', async () => {
    await scannerSaysClean();
    const client = await loginAs(fx, 'client1a');
    const advisor = await loginAs(fx, 'provider1');
    const target = fx.client1a.request;

    const first = await request(app)
      .post(`/api/requests/${target}/uploads`)
      .set('Cookie', client)
      .attach('file', Buffer.from(FIXTURES.pdf.bytes), { filename: 'january.pdf' });
    const second = await request(app)
      .post(`/api/requests/${target}/uploads`)
      .set('Cookie', client)
      .attach('file', REVISED_PDF, { filename: 'february.pdf' });

    // Deciding while naming only the first one: the second arrived unread.
    const partial = await request(app)
      .post(`/api/requests/${target}/accept`)
      .set('Cookie', advisor)
      .send({ versionIds: [first.body.version.id] });
    expect(partial.status).toBe(409);
    expect(partial.body.code).toBe('stale_version');
    expect(partial.body.currentVersionIds).toEqual([first.body.version.id, second.body.version.id]);

    // Naming both is the decision the advisor actually made.
    const accepted = await request(app)
      .post(`/api/requests/${target}/accept`)
      .set('Cookie', advisor)
      .send({ versionIds: [first.body.version.id, second.body.version.id] });
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('accepted');

    // One review per attachment, so each file carries its own decision.
    const reviews = await db.select().from(schema.reviews).where(eq(schema.reviews.requestId, target));
    expect(reviews).toHaveLength(2);
    expect(reviews.map((r) => r.versionId).sort()).toEqual(
      [first.body.version.id, second.body.version.id].sort()
    );
  });

  /**
   * A request holding exactly one attachment is the shape every request had
   * before H5, and the single `versionId` spelling still decides it — otherwise
   * a browser that had not been reloaded would break on the deploy.
   */
  it('H5: the one-attachment case still decides with a single versionId', async () => {
    await scannerSaysClean();
    const client = await loginAs(fx, 'client1a');
    const advisor = await loginAs(fx, 'provider1');
    const target = fx.client1a.request;

    const only = await request(app)
      .post(`/api/requests/${target}/uploads`)
      .set('Cookie', client)
      .attach('file', Buffer.from(FIXTURES.pdf.bytes), { filename: 'january.pdf' });

    const accepted = await request(app)
      .post(`/api/requests/${target}/accept`)
      .set('Cookie', advisor)
      .send({ versionId: only.body.version.id });
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('accepted');
    expect(accepted.body.attachmentCount).toBe(1);
  });

  it('nothing outside workflow/publish.ts writes the publication columns', () => {
    const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
    const owner = path.join('workflow', 'publish.ts');
    const columns = /\b(publishedAt|supersededAt|currentVersionId)\s*:/;
    const writes = /\.(?:set|values)\(\s*\{/g;
    const offenders: string[] = [];

    for (const file of sourceFiles(srcDir)) {
      const relative = path.relative(srcDir, file);
      if (relative === owner) continue;
      const source = fs.readFileSync(file, 'utf8');
      for (const match of source.matchAll(writes)) {
        const from = match.index ?? 0;
        const window = source.slice(from, from + 800);
        const end = window.indexOf('})');
        const body = end === -1 ? window : window.slice(0, end);
        if (columns.test(body)) offenders.push(`${relative} @ char ${from}`);
      }
    }

    expect(offenders).toEqual([]);
  });

  /* 2026-11-11 audit, R1: a line's status had six writers in three files, and a
     rule about it had to be repeated at each. Now one module moves it. Creating
     a line is not a move, so inserts are not checked. A `.set(x)` with a
     computed argument cannot be read here, so each one is named with the reason
     it cannot carry a status. */
  it('nothing outside workflow/line-status.ts moves a line’s status', () => {
    const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
    const owner = path.join('workflow', 'line-status.ts');
    const computed: Record<string, string> = {
      [`${path.join('routes', 'requests.ts')}:updates`]: 'PATCH builds it from patchSchema, which has no status field',
    };
    const updates = /\.update\(\s*schema\.requests\s*\)\s*\.set\(\s*/g;
    const offenders: string[] = [];

    for (const file of sourceFiles(srcDir)) {
      const relative = path.relative(srcDir, file);
      if (relative === owner) continue;
      const source = fs.readFileSync(file, 'utf8');
      for (const match of source.matchAll(updates)) {
        const from = (match.index ?? 0) + match[0].length;
        const rest = source.slice(from, from + 800);
        if (!rest.startsWith('{')) {
          const argument = /^[A-Za-z_$][\w$]*/.exec(rest)?.[0] ?? rest.slice(0, 20);
          if (!computed[`${relative}:${argument}`]) offenders.push(`${relative} @ char ${match.index}: set(${argument})`);
          continue;
        }
        const end = rest.indexOf('})');
        const body = end === -1 ? rest : rest.slice(0, end);
        // `status: x` and the shorthand `{ status, … }` both write it.
        if (/(?:^|[{,\s])status\s*[:,}]/.test(body)) offenders.push(`${relative} @ char ${match.index}`);
      }
    }

    expect(offenders).toEqual([]);
  });

  /* 2026-11-11 audit, R2: a decision was written twice, and the second copy
     never told the client (finding 1) or moved the line (smaller thing 5). A
     review row is a decision, so only the one decision path writes one. */
  it('nothing outside workflow/decisions.ts writes a review', () => {
    const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
    const owner = path.join('workflow', 'decisions.ts');
    const allowed: Record<string, string> = {
      [path.join('db', 'demo.ts')]: 'the demo seeds backdated history, outside any request',
    };
    const offenders = sourceFiles(srcDir)
      .map((file) => path.relative(srcDir, file))
      .filter((relative) => relative !== owner && !allowed[relative])
      .filter((relative) => /\.insert\(\s*schema\.reviews\s*\)/.test(fs.readFileSync(path.join(srcDir, relative), 'utf8')));

    expect(offenders).toEqual([]);
  });

  /* 2026-11-11 audit, R5: the older download route streamed the file itself,
     with the recorded type, inline and unaudited (finding 5). Bytes reach a
     browser only through files/deliver.ts, so no route may open the file. */
  it('no route streams a stored file itself', () => {
    const routesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'routes');
    const byteImports = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](?:(?:node:)?fs(?:\/promises)?|\.\.\/files\/(?:store|sniff)(?:\.js)?)['"]/;
    const fileResponse = /\.(?:sendFile|download)\s*\(/;
    const offenders = sourceFiles(routesDir)
      .filter((file) => {
        const source = fs.readFileSync(file, 'utf8');
        return byteImports.test(source) || fileResponse.test(source);
      })
      .map((file) => path.relative(routesDir, file));

    expect(offenders).toEqual([]);
  });
});
