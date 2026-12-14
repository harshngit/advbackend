import type { Request, Response } from 'express';
import { sendResource } from '../../lib/http.js';
import { requireAuth } from '../../middleware/auth.js';
import type { DetailsBody, IdCardBody } from './enrolment.schemas.js';
import * as service from './enrolment.service.js';

type Body<T> = Request<Record<string, string>, unknown, T>;
const userId = (req: Request) => requireAuth(req).userId;

export async function getVerification(req: Request, res: Response) {
  sendResource(res, await service.getVerification(userId(req)));
}

export async function putPhoto(req: Body<{ fileId: string }>, res: Response) {
  sendResource(res, await service.savePhoto(userId(req), req.body.fileId));
}

export async function putDetails(req: Body<DetailsBody>, res: Response) {
  sendResource(res, await service.saveDetails(userId(req), req.body));
}

export async function putCertificate(req: Body<{ fileId: string }>, res: Response) {
  sendResource(res, await service.saveCertificate(userId(req), req.body.fileId));
}

export async function putIdCard(req: Body<IdCardBody>, res: Response) {
  sendResource(res, await service.saveIdCard(userId(req), req.body));
}

export async function submit(req: Request, res: Response) {
  sendResource(res, await service.submit(userId(req)));
}
