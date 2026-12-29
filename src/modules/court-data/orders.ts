import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { sql } from 'kysely';
import { ORDER_PDF_ENDPOINT } from '../../config/court-data-prices.js';
import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import * as storage from '../../lib/storage.js';
import { uuidv7 } from '../../lib/uuid.js';
import type { Executor } from '../auth/auth.repo.js';
import { findOwnLiveCase } from '../cases/case-access.js';
import { caseNotFound } from '../cases/cases.errors.js';
import { CourtProviderError, courtProvider, providerFailed } from './provider/gate.js';
import { paths } from './provider/endpoints.js';
import { courtSettings } from './settings.js';
import { COURT_SOURCE_LABEL, type CourtData } from './snapshot.js';

/**
 * Module 17-2: court orders. The list and the full text come from Case Detail (free: the text is
 * files[].markdownContent). The certified PDF (signed=true) is fetched on a tap through the gate,
 * stored ONCE per CNR + filename in our storage and served to every linked advocate from there:
 * one paid call per order for all users (plans/17-court-data.md §0 17-C).
 */
export const ORDER_PDF_LINK_TTL_SEC = 300;
export const ORDER_PURGE_DAYS = 90;
export const ORDER_PDF_LABEL = 'Certified copy (eCourts via eCourtsIndia)';
const MAX_PDF_BYTES = 25 * 1024 * 1024;

export const orderUnavailable = () =>
  new AppError(
    422,
    'COURT_ORDER_UNAVAILABLE',
    "The court hasn't published a copy of this order yet. Please try again later.",
  );

export const orderPreparing = () =>
  new AppError(
    503,
    'COURT_ORDER_PREPARING',
    'The certified copy is being prepared. Please try again in a minute.',
    { retryAfterSec: 60 },
  );

const orderNotFound = () => AppError.notFound('Order not found.');

/** Case Detail files.files[] → markdownContent per bare order filename (pdfFile is CNR-prefixed). */
export function orderTexts(raw: unknown, filenames: string[]): Map<string, string> {
  const files = (raw as { files?: { files?: unknown } } | null)?.files?.files;
  const out = new Map<string, string>();
  if (!Array.isArray(files)) return out;
  for (const f of files) {
    if (!f || typeof f !== 'object') continue;
    const r = f as Record<string, unknown>;
    const pdf = typeof r.pdfFile === 'string' ? r.pdfFile : null;
    const md = typeof r.markdownContent === 'string' ? r.markdownContent.trim() : '';
    if (!pdf || !md) continue;
    const name = filenames.find((n) => pdf === n || pdf.endsWith(`-${n}`) || pdf.endsWith(`_${n}`));
    if (name && !out.has(name)) out.set(name, md.slice(0, 2_000_000));
  }
  return out;
}

/** Keeps court_orders in step with a fresh Case Detail (text filled only when we have none). */
export async function syncOrders(ex: Executor, cnr: string, data: CourtData, raw: unknown) {
  if (data.orders.length === 0) return;
  const texts = orderTexts(
    raw,
    data.orders.map((o) => o.filename),
  );
  for (const o of data.orders) {
    const text = texts.get(o.filename) ?? null;
    await ex
      .insertInto('court_orders')
      .values({
        cnr,
        filename: o.filename,
        kind: o.kind,
        order_date: o.date,
        title: o.title,
        text_md: text,
        text_source: text ? 'case_detail' : null,
      })
      .onConflict((oc) =>
        oc.columns(['cnr', 'filename']).doUpdateSet((eb) => ({
          kind: o.kind,
          order_date: o.date,
          title: o.title,
          text_md: sql<string | null>`coalesce(${eb.ref('court_orders.text_md')}, ${text})`,
          text_source: sql<
            string | null
          >`coalesce(${eb.ref('court_orders.text_source')}, ${text ? 'case_detail' : null})`,
          updated_at: new Date(),
        })),
      )
      .execute();
  }
}

/** Links changed: no active link left → start the 90-day purge clock; a new link stops it. */
export async function markOrderLinks(ex: Executor, cnr: string, active: boolean) {
  await ex
    .updateTable('court_orders')
    .set((eb) => ({
      // The clock starts at the LAST unlink and is not moved by later bookkeeping.
      last_unlinked_at: active ? null : sql<Date>`coalesce(${eb.ref('last_unlinked_at')}, now())`,
      updated_at: new Date(),
    }))
    .where('cnr', '=', cnr)
    .execute();
}

interface OrderRow {
  id: string;
  cnr: string;
  filename: string;
  kind: string;
  order_date: string | null;
  title: string | null;
  text_md: string | null;
  text_source: string | null;
  file_id: string | null;
  size_bytes: string | null;
  fetched_at: Date | null;
}

const ORDER_COLS = [
  'o.id',
  'o.cnr',
  'o.filename',
  'o.kind',
  'o.order_date',
  'o.title',
  'o.text_md',
  'o.text_source',
  'o.file_id',
  'o.size_bytes',
  'o.fetched_at',
] as const;

function orderItem(o: OrderRow) {
  return {
    id: o.id,
    cnr: o.cnr,
    kind: o.kind as 'judgment' | 'interim',
    date: o.order_date ? String(o.order_date).slice(0, 10) : null,
    title: o.title,
    hasText: o.text_md !== null,
    pdf: {
      stored: o.file_id !== null,
      certified: true,
      sizeBytes: o.size_bytes === null ? null : Number(o.size_bytes),
      label: ORDER_PDF_LABEL,
    },
    source: COURT_SOURCE_LABEL,
  };
}

async function activeWatchFor(ex: Executor, advocateId: string, caseId: string) {
  return ex
    .selectFrom('cnr_watches')
    .select(['id', 'cnr'])
    .where('case_id', '=', caseId)
    .where('advocate_id', '=', advocateId)
    .where('status', '=', 'active')
    .executeTakeFirst();
}

/** GET /v1/cases/:id/court-orders: newest first (court order date). */
export async function listCaseOrders(userId: string, caseId: string) {
  if (!(await findOwnLiveCase(db, userId, caseId))) throw caseNotFound();
  const w = await activeWatchFor(db, userId, caseId);
  if (!w) throw AppError.notFound('This case is not linked to court data.');
  const rows = await db
    .selectFrom('court_orders as o')
    .select(ORDER_COLS)
    .where('o.cnr', '=', w.cnr.trim())
    .orderBy('o.order_date', (ob) => ob.desc().nullsLast())
    .orderBy('o.filename', 'desc')
    .limit(500)
    .execute();
  return { items: rows.map((r) => orderItem(r as OrderRow)), nextCursor: null };
}

/** The order, only for an advocate with an ACTIVE link to its CNR (else 404). */
export async function orderForAdvocate(userId: string, orderId: string) {
  const r = await db
    .selectFrom('court_orders as o')
    .innerJoin('cnr_watches as w', (j) =>
      j
        .onRef('w.cnr', '=', 'o.cnr')
        .on('w.advocate_id', '=', userId)
        .on('w.status', '=', 'active')
        .on('w.case_id', 'is not', null),
    )
    .innerJoin('cases as c', (j) =>
      j.onRef('c.id', '=', 'w.case_id').on('c.deleted_at', 'is', null),
    )
    .select([...ORDER_COLS, 'w.case_id'])
    .where('o.id', '=', orderId)
    .executeTakeFirst();
  if (!r) throw orderNotFound();
  return r as OrderRow & { case_id: string | null };
}

/** GET /v1/court/orders/:id: the order with its full text (markdown) when we have it. */
export async function getOrder(userId: string, orderId: string) {
  const o = await orderForAdvocate(userId, orderId);
  return {
    ...orderItem(o),
    caseId: o.case_id,
    text: o.text_md,
    textSource: o.text_source as 'case_detail' | 'order_md' | null,
  };
}

const fileCols = [
  'id',
  'bucket',
  'key',
  'mime',
  'size_bytes',
  'sha256',
  'encrypted',
  'encryption_key_version',
  'upload_status',
  'deleted_at',
] as const;

/** The stored PDF when it is still there and whole (size matches), else null. */
export async function storedPdf(fileId: string | null) {
  if (!fileId) return null;
  const f = await db
    .selectFrom('files')
    .select(fileCols)
    .where('id', '=', fileId)
    .executeTakeFirst();
  if (!f || f.upload_status !== 'uploaded' || f.deleted_at) return null;
  const stored = storage.toStoredFile(f);
  const size = await storage.storedSize(stored).catch(() => null);
  return size === stored.sizeBytes ? stored : null;
}

/** Writes the PDF once into our storage (files row, purpose court_order, no owner). */
export async function savePdf(
  bytes: Buffer,
  purpose: 'court_order' | 'fir_pdf' = 'court_order',
): Promise<{ id: string; sha256: string }> {
  await storage.checkCapacity(bytes.length);
  const id = uuidv7();
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const enc = storage.encryptionFor('main');
  const file: storage.StoredFile = {
    id,
    bucket: 'main',
    key: `${purpose}/${id}/${id}`,
    mime: 'application/pdf',
    sizeBytes: bytes.length,
    sha256,
    encrypted: enc.encrypted,
    keyVersion: enc.keyVersion,
  };
  await storage.receiveUpload(file, Readable.from(bytes));
  await db
    .insertInto('files')
    .values({
      id,
      owner_id: null,
      bucket: 'main',
      key: file.key,
      mime: file.mime,
      size_bytes: bytes.length,
      sha256,
      purpose,
      upload_status: 'uploaded',
      scan_status: 'clean',
      encrypted: enc.encrypted,
      encryption_key_version: enc.keyVersion,
      completed_at: new Date(),
    })
    .execute();
  return { id, sha256 };
}

export const isPdf = (b: Buffer) => b.length > 4 && b.subarray(0, 5).toString('latin1') === '%PDF-';

/** The certified PDF bytes (and markdown) out of a provider answer; null = no PDF in it. */
function pdfFrom(source: 'order-md' | 'order', r: { data: unknown; bytes?: Buffer }) {
  if (source === 'order') return { bytes: r.bytes && isPdf(r.bytes) ? r.bytes : null, md: null };
  const d = (r.data ?? {}) as { pdfBase64?: unknown; markdownContent?: unknown };
  const b64 = typeof d.pdfBase64 === 'string' ? d.pdfBase64 : '';
  const bytes = b64 ? Buffer.from(b64, 'base64') : null;
  const md =
    typeof d.markdownContent === 'string' && d.markdownContent.trim() ? d.markdownContent : null;
  return { bytes: bytes && isPdf(bytes) ? bytes : null, md };
}

async function logDownload(
  orderId: string,
  userId: string,
  caseId: string | null,
  servedFrom: 'provider' | 'storage',
  callId: string | null,
) {
  await db
    .insertInto('court_order_downloads')
    .values({
      order_id: orderId,
      user_id: userId,
      case_id: caseId,
      served_from: servedFrom,
      call_id: callId,
    })
    .execute()
    .catch((err) => logger.warn({ err }, 'court order download log failed'));
}

/**
 * GET /v1/court/orders/:id/pdf: a 5-minute signed link to the certified copy. Stored → free (no
 * quota). Not stored → ONE paid call (parallel taps by anyone wait for it), counted to the tapper's
 * courtOrderDownloadsPerMonth; failures (4xx / 5xx / 524) are never charged.
 */
export async function getOrderPdf(userId: string, orderId: string) {
  const o = await orderForAdvocate(userId, orderId);
  const { orderPdfSource: source } = await courtSettings();
  const endpoint = ORDER_PDF_ENDPOINT[source];
  const ref = `${o.cnr}/${o.filename}`;
  type Served = {
    file: storage.StoredFile;
    servedFrom: 'provider' | 'storage';
    callId: string | null;
  };
  const fromStorage = async (): Promise<Served | null> => {
    const row = await db
      .selectFrom('court_orders')
      .select('file_id')
      .where('id', '=', o.id)
      .executeTakeFirst();
    const f = await storedPdf(row?.file_id ?? null);
    return f ? { file: f, servedFrom: 'storage', callId: null } : null;
  };

  let result: Served | null;
  try {
    result = await courtProvider.call<Served>({
      endpoint,
      path:
        source === 'order' ? paths.orderPdf(o.cnr, o.filename) : paths.orderMd(o.cnr, o.filename),
      query: { signed: 'true' },
      trigger: 'user',
      userId,
      ref,
      dedupeKey: ref,
      cached: fromStorage,
      entitlement: 'courtOrderDownloadsPerMonth',
      charge: (r) => ({ charged: pdfFrom(source, r).bytes !== null }),
      store: async (r) => {
        const { bytes, md } = pdfFrom(source, r);
        if (!bytes || bytes.length > MAX_PDF_BYTES) throw orderUnavailable();
        const saved = await savePdf(bytes);
        const old = await db
          .selectFrom('court_orders')
          .select('file_id')
          .where('id', '=', o.id)
          .executeTakeFirst();
        await db
          .updateTable('court_orders')
          .set((eb) => ({
            file_id: saved.id,
            sha256: saved.sha256,
            size_bytes: bytes.length,
            pdf_source: source,
            signed: true,
            fetched_at: new Date(),
            fetched_by: userId,
            purged_at: null,
            // The order text, if Case Detail didn't have it.
            text_md: sql<string | null>`coalesce(${eb.ref('text_md')}, ${md})`,
            text_source: sql<
              string | null
            >`coalesce(${eb.ref('text_source')}, ${md ? 'order_md' : null})`,
            updated_at: new Date(),
          }))
          .where('id', '=', o.id)
          .execute();
        // A broken / missing old copy is dropped only now that the new one is stored.
        if (old?.file_id && old.file_id !== saved.id) {
          await db
            .updateTable('files')
            .set({ deleted_at: new Date() })
            .where('id', '=', old.file_id)
            .execute();
        }
        const callId = (
          await db
            .selectFrom('court_api_calls')
            .select('id')
            .where('endpoint', '=', endpoint)
            .where('ref', '=', ref)
            .where('served_from', '=', 'provider')
            .orderBy('created_at', 'desc')
            .executeTakeFirst()
        )?.id;
        const file = await storedPdf(saved.id);
        if (!file) throw orderUnavailable();
        return { file, servedFrom: 'provider' as const, callId: callId ?? null };
      },
    });
  } catch (err) {
    if (err instanceof CourtProviderError) {
      if (err.status === 404 || err.status === 400) throw orderUnavailable();
      if (err.status === 0 || err.status === 524 || err.status === 429) throw orderPreparing();
      throw providerFailed();
    }
    throw err;
  }
  if (!result) throw orderUnavailable();
  await logDownload(o.id, userId, o.case_id, result.servedFrom, result.callId);
  const link = storage.downloadUrl(result.file, { ttlSec: ORDER_PDF_LINK_TTL_SEC });
  return {
    url: link.url,
    expiresAt: link.expiresAt.toISOString(),
    servedFrom: result.servedFrom,
    certified: true,
    sizeBytes: result.file.sizeBytes,
    label: ORDER_PDF_LABEL,
  };
}

// --- Purge: PDFs 90 days after the LAST unlink -------------------------------------------------
const purgeable = () =>
  db
    .selectFrom('court_orders as o')
    .where('o.file_id', 'is not', null)
    .where('o.last_unlinked_at', '<', sql<Date>`now() - make_interval(days => ${ORDER_PURGE_DAYS})`)
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('cnr_watches as w')
            .select('w.id')
            .whereRef('w.cnr', '=', 'o.cnr')
            .where('w.status', '=', 'active'),
        ),
      ),
    );

export async function countOrdersToPurge() {
  const r = await purgeable()
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .executeTakeFirstOrThrow();
  return { wouldPurge: Number(r.n) };
}

/** Soft-deletes the stored PDFs (the files cleanup removes the bytes); the order rows stay. */
export async function purgeOrders() {
  const rows = await purgeable().select(['o.id', 'o.file_id']).limit(5000).execute();
  for (const r of rows) {
    await db.transaction().execute(async (trx) => {
      await trx
        .updateTable('court_orders')
        .set({ file_id: null, purged_at: new Date(), updated_at: new Date() })
        .where('id', '=', r.id)
        .execute();
      await trx
        .updateTable('files')
        .set({ deleted_at: new Date() })
        .where('id', '=', r.file_id!)
        .execute();
    });
  }
  return { purged: rows.length };
}
