import type { AdminContext } from '../middleware/adminAuth.js';
import type { AuthContext } from '../middleware/auth.js';

declare global {
  namespace Express {
    interface Request {
      /** Set by `authenticate()` / `optionalAuthenticate`. */
      auth?: AuthContext;
      /** Set by `authenticateAdmin()` on /v1/admin routes. */
      admin?: AdminContext;
    }
  }
}

export {};
