// Business-rule failures shared by the browser and the server. The message is
// the Chinese source text that i18n.mjs translates; the HTTP status and stable
// code are explicit, so the server never infers them from the wording.
const CODES = {
  400: 'invalid',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  410: 'expired',
  413: 'too_large',
  429: 'busy',
};

export class DomainError extends Error {
  constructor(message, status = 400, code = CODES[status] || 'invalid') {
    super(message);
    this.name = 'DomainError';
    this.statusCode = status;
    this.status = status;
    this.code = code;
  }
}

export const fail = (message, status = 400, code) => new DomainError(message, status, code);
