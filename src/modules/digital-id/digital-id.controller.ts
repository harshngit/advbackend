import type { Request, Response } from 'express';
import { AppError } from '../../lib/errors.js';
import { sendResource } from '../../lib/http.js';
import { enforce } from '../../lib/rateLimit.js';
import { requireAuth } from '../../middleware/auth.js';
import { renderMessagePage, renderVerifyPage } from './digital-id.page.js';
import * as service from './digital-id.service.js';

/** Public verify: 60 requests / min / IP (JSON and page share the bucket). */
export const PUBLIC_VERIFY_LIMIT_PER_MIN = 60;

const noIndex = (res: Response) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
};

export const limitPublicVerify = (req: Request) =>
  enforce(`public-verify:${req.ip ?? 'unknown'}`, PUBLIC_VERIFY_LIMIT_PER_MIN, 60);

/** GET /v1/advocates/me/digital-id */
export async function getMine(req: Request, res: Response) {
  sendResource(res, await service.getMine(requireAuth(req).userId));
}

/** GET /v1/public/verify/:qrToken (JSON) */
export async function verifyJson(req: Request<{ qrToken: string }>, res: Response) {
  noIndex(res);
  await limitPublicVerify(req);
  sendResource(res, await service.publicVerify(req.params.qrToken));
}

function pageCsp(photoUrl: string | null): string {
  let img = "'none'";
  if (photoUrl) {
    try {
      img = new URL(photoUrl).origin;
    } catch {
      img = "'none'";
    }
  }
  return [
    "default-src 'none'",
    `img-src ${img}`,
    "style-src 'unsafe-inline'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** GET /v/:qrToken (HTML; the QR code points here). */
export async function verifyPage(req: Request<{ qrToken: string }>, res: Response) {
  noIndex(res);
  res.type('html');
  try {
    await limitPublicVerify(req);
    const result = await service.publicVerify(req.params.qrToken);
    res.setHeader('Content-Security-Policy', pageCsp(result.photoUrl));
    res.status(200).send(renderVerifyPage(result));
  } catch (err) {
    res.setHeader('Content-Security-Policy', pageCsp(null));
    if (err instanceof AppError && err.status === 404) {
      res
        .status(404)
        .send(
          renderMessagePage(
            'ID not found',
            'This Digital ID could not be found. Check the QR code or link.',
          ),
        );
      return;
    }
    if (err instanceof AppError && err.status === 429) {
      if (err.retryAfterSec) res.setHeader('Retry-After', String(err.retryAfterSec));
      res
        .status(429)
        .send(renderMessagePage('Too many checks', 'Please wait a minute and try again.'));
      return;
    }
    throw err;
  }
}
