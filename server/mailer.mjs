// Optional outgoing mail. Without MAIL_TRANSPORT the app behaves as before:
// email verification and email password reset are simply unavailable.
//   MAIL_TRANSPORT=smtp  SMTP_URL=smtps://user:pass@smtp.example.com  MAIL_FROM=...
//   MAIL_TRANSPORT=log   (development: messages are written to the server log)
export function createMailer(env = process.env, log = console) {
  const transport = env.MAIL_TRANSPORT;
  if (transport === 'log')
    return {
      enabled: true,
      async send(message) {
        log.info?.(
          { event: 'mail.logged', to: message.to, subject: message.subject },
          message.text,
        );
      },
    };
  if (transport === 'smtp') {
    if (!env.SMTP_URL || !env.MAIL_FROM)
      throw new Error('MAIL_TRANSPORT=smtp requires SMTP_URL and MAIL_FROM.');
    let sender;
    return {
      enabled: true,
      async send({ to, subject, text }) {
        sender ??= (await import('nodemailer')).default.createTransport(env.SMTP_URL);
        await sender.sendMail({ from: env.MAIL_FROM, to, subject, text });
      },
    };
  }
  return { enabled: false, async send() {} };
}
