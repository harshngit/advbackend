import { expireRequests } from './open-requests.client.js';

/** Every 5 minutes (src/jobs/runner.ts): requests past their time → expired. */
export async function runOpenRequestsTick() {
  return { ...(await expireRequests()) };
}
