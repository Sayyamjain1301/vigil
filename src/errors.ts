export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}
export const badRequest = (m: string, details?: unknown) => new HttpError(400, 'bad_request', m, details);
export const unauthorized = (m = 'Authentication required') => new HttpError(401, 'unauthorized', m);
export const forbidden = (m = 'Insufficient permissions') => new HttpError(403, 'forbidden', m);
export const notFound = (what = 'Resource') => new HttpError(404, 'not_found', `${what} not found`);
export const conflict = (m: string) => new HttpError(409, 'conflict', m);
export const tooMany = (m = 'Rate limit exceeded') => new HttpError(429, 'rate_limited', m);
