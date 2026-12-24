import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { createMailer, mailErrorCodes, smtpOptions } from '../server/mailer.mjs';

const env = {
  MAIL_TRANSPORT: 'smtp',
  SMTP_HOST: '127.0.0.1',
  SMTP_USER: 'someone@smtp.example',
  SMTP_PASS: 'secret/with:symbols@',
  MAIL_FROM: 'Bill Splitter <me@example.test>',
};

test('SMTP settings are checked at startup and TLS is always required', () => {
  assert.equal(createMailer({}).enabled, false);
  assert.throws(() => createMailer({ MAIL_TRANSPORT: 'smtp', MAIL_FROM: 'a@b.c' }), /SMTP_URL/);
  assert.throws(() => createMailer({ ...env, MAIL_FROM: '' }), /MAIL_FROM/);
  const brevo = smtpOptions({ ...env, SMTP_PORT: '2525' });
  assert.deepEqual([brevo.port, brevo.secure, brevo.requireTLS], [2525, false, true]);
  assert.deepEqual(brevo.auth, { user: env.SMTP_USER, pass: env.SMTP_PASS });
  assert.equal(smtpOptions({ ...env, SMTP_PORT: '465' }).secure, true);
});

test('the password is never sent to a server without encryption', async (t) => {
  const received = [];
  const server = createServer((socket) => {
    socket.on('error', () => {});
    socket.write('220 test\r\n');
    socket.on('data', (data) => {
      received.push(String(data));
      socket.write(/^EHLO/.test(data) ? '250-test\r\n250 AUTH PLAIN\r\n' : '500 no\r\n');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const mailer = createMailer({ ...env, SMTP_PORT: String(server.address().port) });
  const error = await mailer.send({ to: 'x@example.test', subject: 's', text: 't' }).then(
    () => null,
    (problem) => problem,
  );
  assert.ok(error);
  assert.ok(!received.some((line) => /^(AUTH|MAIL)/.test(line)), received.join(''));
});

test('logged mail errors carry codes, never addresses', () => {
  const error = Object.assign(new Error('550 no such user x@example.test'), {
    code: 'EENVELOPE',
    responseCode: 550,
  });
  assert.deepEqual(mailErrorCodes(error), { code: 'EENVELOPE', responseCode: 550 });
  assert.ok(!JSON.stringify(mailErrorCodes({ code: 'x@example.test' })).includes('@'));
});
