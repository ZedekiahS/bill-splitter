import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import compress from '@fastify/compress';
import { fileURLToPath } from 'node:url';
import { authService, HttpError } from './auth.mjs';
import { DomainError } from '../public/scripts/domain-error.mjs';
import { ledgerService } from './ledgers.mjs';
import { accountService, removeObjects } from './account.mjs';
import { paymentCodeService } from './payment-codes.mjs';
import { reminderService } from './reminders.mjs';
import { assistService } from './assist.mjs';
import { exportStream } from './ledger-export.mjs';
import { importUploads } from './import-uploads.mjs';
import { exchangeRateService } from './exchange-rates.mjs';
import { registerStatementLinks } from './statement-links.mjs';
import { registerOcrAssets } from './ocr-assets.mjs';
import { randomUUID } from 'node:crypto';
import zlib from 'node:zlib';
import {
  errorDiagnostic,
  loggerOptions,
  installRequestLogging,
  RequestLogController,
} from './request-logging.mjs';

export async function buildApp({
  pool,
  origins,
  production = false,
  registration = true,
  registerLimit = 10,
  trustProxy = false,
  logger = false,
  mailer = { enabled: false, async send() {} },
  appOrigins = [],
  receiptStorage = null,
  errorReporter = { enabled: false, capture() {} },
  publicBase = origins[0],
  push = { enabled: false, publicKey: '' },
  assistant = { enabled: false },
}) {
  const allowed = new Set(origins);
  if (
    !allowed.size ||
    (production && [...allowed].some((origin) => !origin.startsWith('https://')))
  )
    throw new Error('Production requires explicit HTTPS PUBLIC_ORIGINS.');
  // Origins of packaged app shells (for example capacitor://localhost). They may
  // call the API cross-origin with a bearer session token, never with cookies.
  const appAllowed = new Set(appOrigins.filter(Boolean));
  for (const origin of appAllowed)
    if (!/^[a-z][a-z0-9+.-]*:\/\/[^\s/]+$/i.test(origin) || allowed.has(origin))
      throw new Error(`Invalid APP_ORIGINS entry: ${origin}`);
  const app = Fastify({
    logger: logger ? loggerOptions(logger === true ? {} : logger) : false,
    logController: new RequestLogController(),
    requestIdHeader: false,
    genReqId: randomUUID,
    trustProxy,
    bodyLimit: 10 * 1024 * 1024,
    requestTimeout: 300000,
  });
  installRequestLogging(app);
  // Ledger JSON grows about 1.6 KB per expense and compresses roughly tenfold.
  // A reverse proxy that already compresses (Caddy) sees Content-Encoding and skips it.
  await app.register(compress, {
    threshold: 2048,
    encodings: ['br', 'gzip'],
    brotliOptions: { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } },
  });
  const auth = authService(pool, { secure: production, registration, registerLimit }),
    ledgers = ledgerService(pool, { receiptStorage });
  const account = accountService(pool, {
    auth,
    ledgers,
    mailer,
    receiptStorage,
  });
  const reminders = reminderService(pool, { ledgers, mailer, push, publicBase, log: app.log });
  app.decorate('reminders', reminders);
  const uploads = importUploads();
  app.addContentTypeParser('application/octet-stream', (_request, stream, done) =>
    done(null, stream),
  );
  app.addHook('onClose', () => uploads.close());
  app.setErrorHandler((error, request, reply) => {
    let status = 500,
      code = 'server_error',
      message = '服务暂时不可用，请稍后重试。';
    if (error instanceof DomainError) {
      // Status and code are declared where the rule is enforced, never inferred
      // from the wording, so copy edits cannot change an API response.
      status = error.statusCode;
      code = error.code;
      message = error.message;
    } else if (error.statusCode === 413) {
      status = 413;
      code = 'too_large';
      message = '文件或请求太大，请减小后重试。';
    } else if ((error.statusCode && error.statusCode < 500) || error instanceof TypeError) {
      status = 400;
      code = 'invalid';
      message = '请求内容无效，请刷新后重试。';
    }
    if (status >= 500)
      errorReporter.capture(error, { route: request.routeOptions.url || 'unmatched' });
    if (status >= 500)
      request.log.error(
        {
          event: 'request.failed',
          route: request.routeOptions.url || 'unmatched',
          status,
          error: errorDiagnostic(error),
        },
        'Request failed',
      );
    reply.code(status).send({ error: { code, message } });
  });
  app.addHook('onRequest', async (request, reply) => {
    reply
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'same-origin')
      .header(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
      )
      .header('X-Frame-Options', 'DENY');
    if (production) reply.header('Strict-Transport-Security', 'max-age=31536000');
    const pathname = request.url.split('?')[0];
    if (pathname.startsWith('/api/')) {
      const origin = request.headers.origin,
        appOrigin = appAllowed.has(origin);
      reply.header('Cache-Control', 'no-store').header('Vary', 'Cookie, Authorization, Origin');
      if (appOrigin)
        reply
          .header('Access-Control-Allow-Origin', origin)
          .header('Access-Control-Expose-Headers', 'Content-Disposition');
      if (request.method === 'OPTIONS') {
        if (!appOrigin) throw new HttpError(403, '请求来源无效，请重新打开应用。');
        reply
          .header('Access-Control-Allow-Methods', 'GET, POST')
          .header(
            'Access-Control-Allow-Headers',
            'Authorization, Content-Type, Idempotency-Key, X-Bill-Splitter, X-Bill-Splitter-Session',
          )
          .header('Access-Control-Max-Age', '600')
          .code(204)
          .send();
        return reply;
      }
      // A bearer token is never sent automatically by a browser, so it cannot be
      // used for cross-site request forgery; cookies still require a known origin.
      const tokenRequest =
        Boolean(auth.bearer(request)) || request.headers['x-bill-splitter-session'] === 'token';
      if (!['GET', 'HEAD'].includes(request.method)) {
        const knownOrigin =
          allowed.has(origin) || (tokenRequest && (appOrigin || origin === undefined));
        if (!knownOrigin || request.headers['x-bill-splitter'] !== '1')
          throw new HttpError(403, '请求来源无效，请重新打开应用。');
        const uploading = pathname === '/api/ledger-import/upload';
        if (
          !request.headers['content-type']?.startsWith(
            uploading ? 'application/octet-stream' : 'application/json',
          )
        )
          throw new HttpError(415, '请求内容无效，请刷新后重试。');
      }
      const previewInvite =
        request.method === 'GET' && /^\/api\/invites\/[^/]+\/preview$/.test(pathname);
      const readStatement =
        request.method === 'POST' &&
        ['/api/statement/view', '/api/statement/respond'].includes(pathname);
      if (
        !pathname.startsWith('/api/auth/') &&
        pathname !== '/api/health' &&
        pathname !== '/api/exchange-rate' &&
        !readStatement &&
        !previewInvite
      ) {
        request.user = await auth.current(request);
        if (!request.user) throw new HttpError(401, '登录已过期，请重新登录。');
      }
    }
  });
  registerStatementLinks(app, pool);
  app.get('/api/health', async () => {
    await pool.query('SELECT 1');
    return { ok: true };
  });
  const lookupRate = exchangeRateService();
  app.get('/api/exchange-rate', (request) => lookupRate(request.query));
  app.get('/api/auth/me', async (request) => ({ user: await auth.current(request) }));
  app.post('/api/auth/register', (request, reply) => auth.register(request, reply));
  app.post('/api/auth/login', (request, reply) => auth.login(request, reply));
  app.post('/api/auth/logout', (request, reply) => auth.logout(request, reply));
  app.post('/api/auth/recovery-code', (request) => auth.recoveryCode(request));
  app.post('/api/auth/recover', (request, reply) => auth.recover(request, reply));
  app.get('/api/auth/config', () => account.config());
  app.post('/api/auth/reset-request', (request) => account.requestReset(request));
  app.post('/api/auth/reset-password', (request, reply) => account.resetPassword(request, reply));
  app.post('/api/account/profile', (request) => account.updateProfile(request));
  app.post('/api/account/password', (request, reply) => account.changePassword(request, reply));
  app.post('/api/account/sign-out-everywhere', (request, reply) =>
    account.signOutEverywhere(request, reply),
  );
  app.post('/api/account/verification-email', (request) => account.sendVerification(request));
  app.post('/api/account/verify-email', (request) => account.verifyEmail(request));
  app.get('/api/account/export', (request) => account.exportData(request));
  app.get('/api/account/deletion-plan', (request) => account.deletionPlan(request));
  app.post('/api/account/delete', (request, reply) => account.deleteAccount(request, reply));
  const result = async (promise) => ({ result: (await promise) ?? null });
  const paymentCodes = paymentCodeService(pool);
  const sendCode = (reply, code) =>
    reply
      .header('Content-Type', code.mime)
      .header('Cache-Control', 'private, no-store')
      .send(code.bytes);
  app.get('/api/account/payment-codes', (request) => paymentCodes.mine(request.user));
  app.post('/api/account/payment-codes', (request) =>
    paymentCodes.save(request.user, request.body),
  );
  app.post('/api/account/payment-codes/remove', (request) =>
    paymentCodes.remove(request.user, request.body),
  );
  app.get('/api/account/payment-codes/:kind', async (request, reply) =>
    sendCode(reply, await paymentCodes.image(request.user, request.params.kind)),
  );
  app.get('/api/ledgers/:id/payment-codes', (request) =>
    paymentCodes.forLedger(request.user, request.params.id),
  );
  app.get('/api/ledgers/:id/members/:memberId/payment-codes/:kind', async (request, reply) =>
    sendCode(
      reply,
      await paymentCodes.image(request.user, request.params.kind, {
        ledgerId: request.params.id,
        memberId: request.params.memberId,
      }),
    ),
  );
  const assist = assistService({ ledgers, assistant, auth, log: app.log });
  app.get('/api/assist', () => assist.config());
  app.post('/api/ledgers/:id/assist/sentence', (request) =>
    assist.sentence(request.user, request.params.id, request.body),
  );
  app.post('/api/ledgers/:id/assist/receipt', (request) =>
    assist.receipt(request.user, request.params.id, request.body),
  );
  app.get('/api/reminders', (request) => reminders.config(request.user));
  app.post('/api/reminders/subscribe', (request) =>
    reminders.subscribe(request.user, request.body),
  );
  app.post('/api/reminders/unsubscribe', (request) =>
    reminders.unsubscribe(request.user, request.body),
  );
  app.post('/api/reminders/settings', (request) => reminders.savePrefs(request.user, request.body));
  app.post('/api/reminders/test', (request) => reminders.test(request.user));
  app.get('/api/ledgers', (request) => ledgers.list(request.user));
  app.get('/api/departed-statements', (request) => ledgers.departedStatements(request.user));
  app.post('/api/personal-budget', (request) =>
    result(
      ledgers.savePersonalBudget(request.user, request.body, request.headers['idempotency-key']),
    ),
  );
  app.get('/api/personal-consumption', (request) => ledgers.personalConsumption(request.user));
  app.get('/api/ledger-updates', (request) => ledgers.updates(request.user));
  app.post('/api/ledgers', (request) =>
    result(ledgers.create(request.user, request.body, request.headers['idempotency-key'])),
  );
  app.post('/api/ledger-import/preview', { bodyLimit: 29 * 1024 * 1024 }, (request) =>
    ledgers.previewImport(request.user, request.body),
  );
  app.post('/api/ledger-import', { bodyLimit: 29 * 1024 * 1024 }, (request) =>
    result(ledgers.import(request.user, request.body, request.headers['idempotency-key'])),
  );
  app.post('/api/ledger-import/upload', async (request) => {
    const { token, archive } = await uploads.receive(
      request.user,
      request.body,
      request.query.format,
    );
    try {
      return { ...(await ledgers.previewArchive(request.user, archive)), token };
    } catch (error) {
      await uploads.remove(token);
      throw error;
    }
  });
  app.post('/api/ledger-import/commit', async (request) => {
    const payload = request.body;
    if (!payload || typeof payload.token !== 'string') throw new HttpError(400, '请选择备份文件。');
    let acquired = false,
      committed = false;
    try {
      const id = await ledgers.importUploaded(
        request.user,
        payload,
        request.headers['idempotency-key'],
        () => {
          const archive = uploads.acquire(request.user, payload.token);
          acquired = true;
          return archive;
        },
      );
      committed = true;
      return { result: id };
    } finally {
      if (acquired) {
        if (committed) await uploads.remove(payload.token);
        else uploads.release(payload.token);
      }
    }
  });
  app.get('/api/ledgers/:id/export', async (request, reply) => {
    const snapshot = await ledgers.get(request.user, request.params.id);
    const archive = exportStream(snapshot, (id) =>
      ledgers.receipt(request.user, request.params.id, id),
    );
    reply
      .header('Content-Type', 'application/zip')
      .header(
        'Content-Disposition',
        `attachment; filename="ledger.zip"; filename*=UTF-8''${encodeURIComponent(archive.fileName).replace(/'/g, '%27')}`,
      );
    return reply.send(archive.stream);
  });
  app.get('/api/ledgers/:id', (request) => ledgers.get(request.user, request.params.id));
  app.post('/api/ledgers/:id/delete', async (request) => {
    const keys = await ledgers.remove(
      request.user,
      request.params.id,
      request.body,
      request.headers['idempotency-key'],
    );
    await removeObjects(receiptStorage, keys, request.log);
    return { ok: true };
  });
  app.post('/api/ledgers/:id/commands', (request) =>
    result(
      ledgers.command(
        request.user,
        request.params.id,
        request.body,
        request.headers['idempotency-key'],
      ),
    ),
  );
  app.get('/api/invites/:token/preview', (request) =>
    ledgers.previewInvitation(request.params.token),
  );
  app.get('/api/invites/:token', (request) =>
    ledgers.invitation(request.user, request.params.token),
  );
  app.post('/api/invites/:token/commands', (request) =>
    result(
      ledgers.invitationCommand(
        request.user,
        request.params.token,
        request.body,
        request.headers['idempotency-key'],
      ),
    ),
  );
  app.get('/api/ledgers/:id/receipts/:receiptId', async (request, reply) => {
    const file = await ledgers.receipt(request.user, request.params.id, request.params.receiptId);
    reply
      .header('Content-Type', file.mime)
      .header(
        'Content-Disposition',
        `${file.mime === 'application/pdf' ? 'attachment' : 'inline'}; filename="receipt"; filename*=UTF-8''${encodeURIComponent(file.name).replace(/'/g, '%27')}`,
      );
    return reply.send(file.bytes);
  });
  // Unversioned entry points and modules must revalidate after an application update.
  await app.register(staticFiles, {
    root: fileURLToPath(new URL('../public/', import.meta.url)),
    index: 'index.html',
    cacheControl: false,
    // Authorize the normalized path (and final index path) used by the static
    // server, rather than independently interpreting the raw request URL.
    allowedPath: (pathname) => {
      const path = '/' + pathname.replace(/^\/+/, '');
      return (
        !path.startsWith('/__/') &&
        (!/\.html$/i.test(path) || ['/app.html', '/index.html', '/statement.html'].includes(path))
      );
    },
    setHeaders: (reply) => {
      if (!reply.hasHeader('Cache-Control')) reply.header('Cache-Control', 'no-cache');
    },
  });
  registerOcrAssets(app);
  return app;
}
