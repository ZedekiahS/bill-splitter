import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createErrorReporter } from '../server/error-reporting.mjs';

test('reporting is off without a DSN and rejects malformed ones', () => {
  assert.equal(createErrorReporter({}).enabled, false);
  assert.throws(() => createErrorReporter({ SENTRY_DSN: 'https://sentry.example/abc' }));
});

test('reports carry diagnostics only, never the message, and are rate limited', async () => {
  const calls = [];
  let time = 1_000_000;
  const reporter = createErrorReporter(
    { SENTRY_DSN: 'https://publickey@o1.ingest.sentry.example/42', NODE_ENV: 'production' },
    {
      release: 'abc123',
      now: () => time,
      request: async (url, init) => {
        calls.push({ url, init });
        return new Response('{}', { status: 200 });
      },
    },
  );
  const secret = new Error('duplicate key value (email)=(alice@example.com)');
  secret.code = '23505';
  assert.equal(await reporter.capture(secret, { route: '/api/auth/register' }), true);
  const { url, init } = calls[0];
  assert.equal(url, 'https://o1.ingest.sentry.example/api/42/envelope/');
  assert.match(init.headers['X-Sentry-Auth'], /sentry_key=publickey/);
  assert.ok(!init.body.includes('alice@example.com'));
  const event = JSON.parse(init.body.split('\n')[2]);
  assert.equal(event.exception.values[0].value, '23505');
  assert.equal(event.tags.route, '/api/auth/register');
  assert.equal(event.release, 'abc123');
  for (let i = 0; i < 40; i++) await reporter.capture(new Error('x'));
  assert.equal(calls.length, 30);
  time += 11 * 60 * 1000;
  await reporter.capture(new Error('x'));
  assert.equal(calls.length, 31);
});
