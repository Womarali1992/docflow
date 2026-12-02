/**
 * Shared delivery for published versions, including the stable document link.
 */
import { open, type FileHandle } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import type { Request, Response } from 'express';
import { auditRequest } from '../db/audit.js';
import { db } from '../db/client.js';
import type { Document, DocumentVersion } from '../db/schema.js';
import { absPathForKey } from './store.js';
import { SNIFF_MAX_BYTES, sniffHead } from './sniff.js';
import { contentDisposition } from './filename.js';

const PREVIEWABLE = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp']);

// Open links preview supported types and download everything else.
type DeliveryMode = 'download' | 'preview' | 'open';

function unavailable(res: Response, version: DocumentVersion): boolean {
  if (version.scanStatus === 'infected') {
    res.status(409).json({ error: 'This file did not pass the virus check and cannot be opened.', code: 'infected' });
    return true;
  }
  if (version.scanStatus !== 'clean' || version.publishedAt === null) {
    res.status(409).json({ error: 'This file is still being checked. It will open once the check finishes.', code: 'not_available_yet' });
    return true;
  }
  return false;
}

/** Records a permitted read before sending bytes from the same file it inspected. */
export async function deliver(
  req: Request,
  res: Response,
  document: Document,
  version: DocumentVersion,
  mode: DeliveryMode
): Promise<void> {
  if (version.documentId !== document.id) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (unavailable(res, version)) return;

  let file: FileHandle;
  try {
    file = await open(absPathForKey(version.storageKey), 'r');
  } catch {
    res.status(404).json({ error: 'File missing' });
    return;
  }

  try {
    const head = Buffer.alloc(SNIFF_MAX_BYTES);
    let bytesRead: number;
    try {
      ({ bytesRead } = await file.read(head, 0, head.length, 0));
    } catch {
      res.status(404).json({ error: 'File missing' });
      return;
    }

    // A positive match from the bounded parser is required for inline delivery.
    const detected = await sniffHead(head.subarray(0, bytesRead)).catch(() => null);
    const contentType = detected?.mime ?? 'application/octet-stream';
    const previewable = PREVIEWABLE.has(contentType);
    if (mode === 'preview' && !previewable) {
      res.status(415).json({
        error: 'This file type cannot be shown in the browser. Download it instead.',
        code: 'not_previewable',
      });
      return;
    }
    const inline = mode !== 'download' && previewable;
    const disposition = contentDisposition(inline ? 'inline' : 'attachment', version.originalFilename);

    if (res.destroyed) return;
    await db.transaction((tx) => auditRequest(req, {
      action: inline ? 'document.previewed' : 'document.downloaded',
      targetType: 'document_version',
      targetId: version.id,
      clientId: document.clientId,
      meta: { documentId: document.id, versionNo: version.versionNo },
    }, tx));

    if (res.destroyed) return;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', String(version.sizeBytes));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', disposition);
    if (inline) res.setHeader('Content-Security-Policy', 'sandbox');
    try {
      await pipeline(file.createReadStream({ start: 0 }), res);
    } catch (error) {
      // Pipeline has closed the response. A second response would throw.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ERR_STREAM_PREMATURE_CLOSE' && code !== 'ECONNRESET' && code !== 'ABORT_ERR') {
        console.error('[files] delivery stream failed:', error);
      }
    }
  } finally {
    await file.close();
  }
}
