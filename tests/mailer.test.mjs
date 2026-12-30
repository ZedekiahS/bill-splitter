import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import nodemailer from 'nodemailer';
import { email, HttpError } from '../server/auth.mjs';
import { createMailer, mailErrorCodes, smtpOptions } from '../server/mailer.mjs';

const env = {
  MAIL_TRANSPORT: 'smtp',
  SMTP_HOST: '127.0.0.1',
  SMTP_USER: 'someone@smtp.example',
  SMTP_PASS: 'secret/with:symbols@',
  MAIL_FROM: 'Bill Splitter <me@example.test>',
};

const invalidRecipients = [
  'one@example.test,two@example.test',
  'one,two@example.test',
  'one;two@example.test',
  '<one@example.test>',
  'Name<one@example.test>',
  'group:one@example.test;',
  '"one"@example.test',
  'one(comment)@example.test',
  'one@example.test\r\n',
  'one\n@example.test',
  'one\u0000@example.test',
  'one@two@example.test',
  'one..two@example.test',
  'one@example..test',
  'one@-example.test',
  'one@example.test,',
  'one@localhost',
  ['one@example.test', 'two@example.test'],
  { address: 'one@example.test' },
];

test('only a single plain mailbox can be registered or used for email codes', () => {
  assert.equal(email('  First.Last+Trip@Sub.Example.TEST  '), 'first.last+trip@sub.example.test');
  assert.equal(email("O'Neil@EXAMPLE.TEST"), "o'neil@example.test");
  assert.equal(email('成员@例子.测试'), '成员@例子.测试');
  for (const to of invalidRecipients)
    assert.throws(() => email(to), { name: 'HttpError', statusCode: 400 });
});

test('stored recipient values are rechecked before any SMTP or log delivery', async (t) => {
  const stream = nodemailer.createTransport({ streamTransport: true, buffer: true });
  const create = t.mock.method(nodemailer, 'createTransport', () => stream);
  const send = t.mock.method(stream, 'sendMail');
  const info = t.mock.fn();
  const smtp = createMailer(env);
  const logger = createMailer({ MAIL_TRANSPORT: 'log' }, { info });
  const message = { subject: 'Reminder', text: 'Test message' };
  for (const to of invalidRecipients) {
    await assert.rejects(smtp.send({ ...message, to }), HttpError);
    await assert.rejects(logger.send({ ...message, to }), HttpError);
  }
  assert.equal(create.mock.callCount(), 0);
  assert.equal(info.mock.callCount(), 0);
  const to = 'member+trip@example.test';
  await smtp.send({ ...message, to });
  assert.equal(send.mock.callCount(), 1);
  const [delivery] = send.mock.calls;
  assert.deepEqual(delivery.arguments[0].to, { address: to });
  assert.deepEqual((await delivery.result).envelope.to, [to]);
});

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
