import { Router } from 'express';
import { asyncHandler } from '../../lib/http.js';
import { liveness, readiness } from './health.controller.js';

export const healthRouter = Router();

healthRouter.get('/', asyncHandler(readiness));
healthRouter.get('/live', asyncHandler(liveness));
