import type { Request, Response } from 'express';
import { sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { requireAuth } from '../../middleware/auth.js';
import type {
  CreateCaseBody,
  CreateFeeBody,
  CreateHearingBody,
  CreateNoteBody,
  ListCasesQuery,
  ListHearingsQuery,
  PageQuery,
  PatchCaseBody,
  PatchFeeBody,
  PatchHearingBody,
  PatchNoteBody,
} from './cases.schemas.js';
import * as cases from './cases.service.js';
import * as fees from './fees.service.js';
import * as hearings from './hearings.service.js';
import * as notes from './notes.service.js';

/** validate() has already replaced params / query / body with the parsed values. */
const caller = (req: Request): cases.Caller => ({
  userId: requireAuth(req).userId,
  ip: req.ip ?? null,
});
const uid = (req: Request) => requireAuth(req).userId;
const query = <T>(req: Request) => req.query as unknown as T;

type IdParams = { id: string };

// --- Cases ---
export async function listCases(req: Request, res: Response) {
  const page = await cases.listCases(caller(req), query<ListCasesQuery>(req));
  sendList(res, page.items, page.nextCursor);
}

export async function createCase(
  req: Request<Record<string, string>, unknown, CreateCaseBody>,
  res: Response,
) {
  sendResource(res, await cases.createCaseForAdvocate(caller(req), req.body), 201);
}

export async function getCase(req: Request<IdParams>, res: Response) {
  sendResource(res, await cases.getCaseDetail(caller(req), req.params.id));
}

export async function patchCase(req: Request<IdParams, unknown, PatchCaseBody>, res: Response) {
  sendResource(res, await cases.updateCase(caller(req), req.params.id, req.body));
}

export async function deleteCase(req: Request<IdParams>, res: Response) {
  await cases.deleteCase(caller(req), req.params.id);
  sendNoContent(res);
}

export async function unlinkClient(req: Request<IdParams>, res: Response) {
  await cases.unlinkClient(caller(req), req.params.id);
  sendNoContent(res);
}

export async function restoreCase(req: Request<IdParams>, res: Response) {
  sendResource(res, await cases.restoreCase(caller(req), req.params.id));
}

// --- Hearings ---
type HearingParams = { id: string; hid: string };

export async function listHearings(req: Request<IdParams>, res: Response) {
  const page = await hearings.listHearings(uid(req), req.params.id, query<ListHearingsQuery>(req));
  sendList(res, page.items, page.nextCursor);
}

export async function createHearing(
  req: Request<IdParams, unknown, CreateHearingBody>,
  res: Response,
) {
  sendResource(res, await hearings.createHearing(uid(req), req.params.id, req.body), 201);
}

export async function patchHearing(
  req: Request<HearingParams, unknown, PatchHearingBody>,
  res: Response,
) {
  const { id, hid } = req.params;
  sendResource(res, await hearings.updateHearing(uid(req), id, hid, req.body));
}

export async function deleteHearing(req: Request<HearingParams>, res: Response) {
  await hearings.deleteHearing(uid(req), req.params.id, req.params.hid);
  sendNoContent(res);
}

// --- Notes ---
type NoteParams = { id: string; nid: string };

export async function listNotes(req: Request<IdParams>, res: Response) {
  const page = await notes.listNotes(uid(req), req.params.id, query<PageQuery>(req));
  sendList(res, page.items, page.nextCursor);
}

export async function createNote(req: Request<IdParams, unknown, CreateNoteBody>, res: Response) {
  sendResource(res, await notes.createNote(uid(req), req.params.id, req.body), 201);
}

export async function patchNote(req: Request<NoteParams, unknown, PatchNoteBody>, res: Response) {
  const { id, nid } = req.params;
  sendResource(res, await notes.updateNote(uid(req), id, nid, req.body));
}

export async function deleteNote(req: Request<NoteParams>, res: Response) {
  await notes.deleteNote(uid(req), req.params.id, req.params.nid);
  sendNoContent(res);
}

// --- Fees ---
type FeeParams = { id: string; fid: string };

export async function listFees(req: Request<IdParams>, res: Response) {
  const page = await fees.listFees(uid(req), req.params.id, query<PageQuery>(req));
  sendList(res, page.items, page.nextCursor, { ...page.totals });
}

export async function createFee(req: Request<IdParams, unknown, CreateFeeBody>, res: Response) {
  sendResource(res, await fees.createFee(uid(req), req.params.id, req.body), 201);
}

export async function patchFee(req: Request<FeeParams, unknown, PatchFeeBody>, res: Response) {
  const { id, fid } = req.params;
  sendResource(res, await fees.updateFee(uid(req), id, fid, req.body));
}

export async function deleteFee(req: Request<FeeParams>, res: Response) {
  await fees.deleteFee(uid(req), req.params.id, req.params.fid);
  sendNoContent(res);
}
