import type { AuthContext } from '../middleware/auth.js';

declare global {
  namespace Express {
    interface Request {
      /** Set by `authenticate()` / `optionalAuthenticate`. */
      auth?: AuthContext;
    }
  }
}

export {};
