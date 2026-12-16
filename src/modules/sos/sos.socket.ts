import type { Socket } from 'socket.io';
import { z } from 'zod';
import { SOS } from '../../config/sos.js';
import { AppError } from '../../lib/errors.js';
import { latLngBody } from '../../lib/geo.js';
import { recordLocations } from './sos.service.js';

/**
 * Client → server `sos:location` (plans/11-sos.md §4): `{ incidentId, lat, lng, accuracyM, at }`,
 * ack `{ ok: true }` or `{ ok: false, code }`. Requester (open incident) or an accepted responder
 * (live incident). At most one per 2 s per socket (RATE_LIMITED).
 */
const payload = z.object({
  incidentId: z.string().uuid(),
  ...latLngBody,
  accuracyM: z.number().min(0).max(5000).nullish(),
  at: z.string().datetime({ offset: true }).nullish(),
});

export function registerSosSocket(socket: Socket, userId: string): void {
  let lastAt = 0;
  socket.on('sos:location', async (raw: unknown, ack?: (r: unknown) => void) => {
    const reply = (r: unknown) => {
      if (typeof ack === 'function') ack(r);
    };
    const now = Date.now();
    if (now - lastAt < SOS.socketLocationMinMs) return reply({ ok: false, code: 'RATE_LIMITED' });
    const parsed = payload.safeParse(raw);
    if (!parsed.success) return reply({ ok: false, code: 'VALIDATION_FAILED' });
    lastAt = now;
    const p = parsed.data;
    try {
      await recordLocations(userId, p.incidentId, [
        { lat: p.lat, lng: p.lng, accuracyM: p.accuracyM ?? null, recordedAt: p.at ?? null },
      ]);
      reply({ ok: true });
    } catch (err) {
      reply({ ok: false, code: err instanceof AppError ? err.code : 'INTERNAL' });
    }
  });
}
