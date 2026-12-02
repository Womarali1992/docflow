/**
 * Version history and delivery. Mounted alongside `documents.ts` on
 * `/api/documents`, because that is where the resource lives.
 *
 * Reading the record leaves `storageKey` and `sha256` on the server. Reading the
 * *bytes* goes through `files/deliver.ts`, the one way bytes leave the server,
 * whose rules are written there: only a clean, published version; the type from
 * the sniffed bytes; inline only for what a browser shows safely, sandboxed;
 * every read audited. `preview` is the narrow mode: an Office file is 415 there,
 * never an inline render.
 */
import { asyncRouter } from './async-router.js';
import { desc, eq } from 'drizzle-orm';
import { db, schema } from '../db/client.js';
import { authenticate } from '../middleware/auth.js';
import { deliver } from '../files/deliver.js';
import { serializeReview, serializeVersion } from './serialize.js';
import { findDocument, findVersion, notFound } from './scope.js';

const router = asyncRouter();
router.use(authenticate);

router.get('/:id/versions', async (req, res) => {
  const doc = await findDocument(req.auth!, req.params.id);
  if (!doc) return notFound(res);

  const versions = await db
    .select()
    .from(schema.documentVersions)
    .where(eq(schema.documentVersions.documentId, doc.id))
    .orderBy(desc(schema.documentVersions.versionNo));

  const reviews = await db.select().from(schema.reviews).where(eq(schema.reviews.documentId, doc.id));
  const reviewsByVersion = new Map<string, ReturnType<typeof serializeReview>[]>();
  for (const r of reviews) {
    if (!r.versionId) continue;
    reviewsByVersion.set(r.versionId, [...(reviewsByVersion.get(r.versionId) ?? []), serializeReview(r)]);
  }

  res.json(
    versions.map((v) => ({
      ...serializeVersion(v),
      // The decision made about this particular version, not the document as a whole.
      reviews: reviewsByVersion.get(v.id) ?? [],
      isCurrent: doc.currentVersionId === v.id,
    }))
  );
});

router.get('/:id/versions/:versionId', async (req, res) => {
  const found = await findVersion(req.auth!, req.params.id, req.params.versionId);
  if (!found) return notFound(res);
  res.json(serializeVersion(found.version));
});

/* ---------------------------------------------------------------- delivery */

router.get('/:id/versions/:versionId/download', async (req, res) => {
  const found = await findVersion(req.auth!, req.params.id, req.params.versionId);
  if (!found) return notFound(res);
  await deliver(req, res, found.document, found.version, 'download');
});

router.get('/:id/versions/:versionId/preview', async (req, res) => {
  const found = await findVersion(req.auth!, req.params.id, req.params.versionId);
  if (!found) return notFound(res);
  await deliver(req, res, found.document, found.version, 'preview');
});

export default router;
