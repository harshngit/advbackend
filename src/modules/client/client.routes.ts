import { Router, type RequestHandler } from 'express';
import { asyncHandler } from '../../lib/http.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { validate, type RequestSchemas } from '../../middleware/validate.js';
import * as c from './client.controller.js';
import * as s from './client.schemas.js';

/**
 * Mounted at /v1/client (Module 15c). Clients only (advocate → 403). A case that isn't linked to
 * me, isn't shared, is deleted, or whose advocate and I have blocked each other → 404.
 */
export const clientRouter = Router();

const route = (schemas: RequestSchemas, ...rest: RequestHandler[]) => [
  authenticate(),
  allow(['client']),
  validate(schemas),
  ...rest,
];
const byId = { params: s.clientCaseParams };

clientRouter.get('/home', route({}, asyncHandler(c.home)));
clientRouter.get('/cases', route({ query: s.listClientCasesQuery }, asyncHandler(c.listCases)));
clientRouter.get('/cases/:id', route(byId, asyncHandler(c.getCase)));
clientRouter.get(
  '/cases/:id/documents',
  route({ ...byId, query: s.listDocsOfCaseQuery }, asyncHandler(c.caseDocuments)),
);
clientRouter.delete('/cases/:id/link', route(byId, asyncHandler(c.leaveCase)));
clientRouter.get(
  '/documents',
  route({ query: s.listClientDocumentsQuery }, asyncHandler(c.documents)),
);
