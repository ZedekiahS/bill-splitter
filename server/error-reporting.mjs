import { randomUUID } from 'node:crypto';
import { errorDiagnostic } from './request-logging.mjs';

// Optional server error reporting to Sentry or a Sentry-compatible service
// (self-hosted Sentry, GlitchTip). Set SENTRY_DSN to enable. Only the same
// allowlisted diagnostics as the logs are sent: error type, code and source
// locations, the route pattern and the release. Never messages, URLs, headers,
// bodies or user data.
export function createErrorReporter(
  env = process.env,
  { request = fetch, release, now = Date.now } = {},
) {
  if (!env.SENTRY_DSN) return { enabled: false, capture() {} };
  const dsn = new URL(env.SENTRY_DSN);
  const project = dsn.pathname.replace(/^\/+|\/+$/g, '');
  if (!dsn.username || !/^\d+$/.test(project)) throw new Error('SENTRY_DSN is not a valid DSN.');
  const endpoint = `${dsn.protocol}//${dsn.host}/api/${project}/envelope/`;
  const auth = `Sentry sentry_version=7, sentry_key=${dsn.username}, sentry_client=bill-splitter/1`;
  const windowMs = 10 * 60 * 1000,
    limit = 30;
  let windowStart = 0,
    sent = 0;
  return {
    enabled: true,
    capture(error, { route = 'unknown', kind = 'request' } = {}) {
      const time = now();
      if (time - windowStart > windowMs) {
        windowStart = time;
        sent = 0;
      }
      if (++sent > limit) return Promise.resolve(false);
      const diagnostic = errorDiagnostic(error);
      const eventId = randomUUID().replace(/-/g, '');
      const event = {
        event_id: eventId,
        timestamp: time / 1000,
        platform: 'node',
        level: 'error',
        logger: kind,
        ...(release ? { release } : {}),
        environment: env.NODE_ENV || 'development',
        tags: { route },
        exception: {
          values: [
            {
              type: diagnostic.type,
              value: diagnostic.code || diagnostic.type,
              stacktrace: {
                frames: diagnostic.sites
                  .map((site) => {
                    const [file, line, column] = site.split(':');
                    return { filename: file, lineno: +line, colno: +column, in_app: true };
                  })
                  .reverse(),
              },
            },
          ],
        },
      };
      const body = [
        JSON.stringify({ event_id: eventId, sent_at: new Date(time).toISOString() }),
        JSON.stringify({ type: 'event' }),
        JSON.stringify(event),
      ].join('\n');
      return request(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-sentry-envelope', 'X-Sentry-Auth': auth },
        body,
        signal: AbortSignal.timeout(5000),
      }).then(
        (response) => response.ok,
        () => false,
      );
    },
  };
}
