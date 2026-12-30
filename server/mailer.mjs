// Optional outgoing mail. Without MAIL_TRANSPORT the app behaves as before:
// email verification and email password reset are simply unavailable.
//   MAIL_TRANSPORT=smtp  MAIL_FROM=...  and either
//     SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS (the values as the provider shows them)
//     SMTP_URL=smtps://user:pass@smtp.example.com (special characters URL-encoded)
//   MAIL_TRANSPORT=log   (development: messages are written to the server log)
import { email } from './auth.mjs';

// A person is waiting for the result, so give up well before nodemailer's minutes.
const TIMEOUTS = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000 };

export function smtpOptions(env) {
  if (!env.MAIL_FROM) throw new Error('MAIL_TRANSPORT=smtp requires MAIL_FROM.');
  if (env.SMTP_URL) return { url: env.SMTP_URL, ...TIMEOUTS };
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS)
    throw new Error(
      'MAIL_TRANSPORT=smtp requires SMTP_URL, or SMTP_HOST, SMTP_USER and SMTP_PASS.',
    );
  const port = Number(env.SMTP_PORT || 587);
  // Port 465 speaks TLS from the start. Every other port must upgrade with
  // STARTTLS before the password is sent; an unencrypted fallback is refused.
  const secure = port === 465;
  return {
    host: env.SMTP_HOST,
    port,
    secure,
    requireTLS: !secure,
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    ...TIMEOUTS,
  };
}

// SMTP error messages can repeat the recipient's address; only codes are logged.
export const mailErrorCodes = (error) => ({
  code: /^E[A-Z]{2,20}$/.test(error?.code || '') ? error.code : undefined,
  responseCode: Number.isInteger(error?.responseCode) ? error.responseCode : undefined,
});

export function createMailer(env = process.env, log = console) {
  const transport = env.MAIL_TRANSPORT;
  if (transport === 'log')
    return {
      enabled: true,
      async send(message) {
        log.info?.(
          { event: 'mail.logged', to: email(message.to), subject: message.subject },
          message.text,
        );
      },
    };
  if (transport === 'smtp') {
    const options = smtpOptions(env);
    let sender;
    return {
      enabled: true,
      async send({ to, subject, text }) {
        // Reminders can use addresses stored before signup validation changed.
        const recipient = { address: email(to) };
        sender ??= (await import('nodemailer')).default.createTransport(options);
        await sender.sendMail({ from: env.MAIL_FROM, to: recipient, subject, text });
      },
    };
  }
  return { enabled: false, async send() {} };
}
