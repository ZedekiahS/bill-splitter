import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../server/app.mjs';
import { database, migrate } from '../server/database.mjs';

// An opt-in drill with PostgreSQL tools on PATH. All databases are created in
// a fresh authenticated cluster, independent of .env and .env.test.
test('a full database restore preserves the ledger, attachments and request receipts but expires old access', async () => {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'bs-restore-drill-'));
  const data = join(directory, 'pgdata'),
    secretFile = join(directory, 'pw');
  const role = 'restore_qa',
    secret = randomUUID();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG/i.test(key)));
  const probe = createServer();
  await new Promise((resolve, reject) =>
    probe.once('error', reject).listen(0, '127.0.0.1', resolve),
  );
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  Object.assign(env, {
    PGHOST: '127.0.0.1',
    PGPORT: String(port),
    PGUSER: role,
    PGPASSWORD: secret,
  });
  const run = (tool, args) => execFileSync(tool, args, { env, windowsHide: true, stdio: 'pipe' });
  const restore = fileURLToPath(new URL('../scripts/restore-database.mjs', import.meta.url));
  const origin = 'http://localhost',
    applications = [];
  async function open(name) {
    const pool = database(`postgresql://${role}:${secret}@127.0.0.1:${port}/${name}`);
    const app = await buildApp({ pool, origins: [origin] });
    applications.push({ app, pool });
    const request = async (method, url, payload, cookie = '', key = randomUUID(), status = 200) => {
      const response = await app.inject({
        method,
        url,
        payload,
        headers: {
          origin,
          'x-bill-splitter': '1',
          'content-type': 'application/json',
          'idempotency-key': key,
          cookie,
        },
      });
      assert.equal(response.statusCode, status, method + ' ' + url);
      return response;
    };
    return { pool, request };
  }
  let started = false;
  try {
    await writeFile(secretFile, secret + '\n', { mode: 0o600 });
    run('initdb', [
      '-D',
      data,
      '-U',
      role,
      '--auth=scram-sha-256',
      '--encoding=UTF8',
      '--pwfile',
      secretFile,
    ]);
    // A background postgres on Windows can inherit the parent's pipe even
    // after pg_ctl exits. All daemon diagnostics go to its dedicated log.
    execFileSync(
      'pg_ctl',
      [
        '-D',
        data,
        '-l',
        join(directory, 'postgres.log'),
        '-o',
        `-h 127.0.0.1 -p ${port}`,
        '-w',
        'start',
      ],
      { env, windowsHide: true, stdio: 'ignore' },
    );
    started = true;
    run('createdb', ['source_test']);
    const source = await open('source_test');
    await migrate(source.pool);
    const account = { email: 'restore@example.test', displayName: 'QA', password: randomUUID() };
    const signup = await source.request('POST', '/api/auth/register', account);
    const oldCookie = signup.headers['set-cookie'].split(';')[0];
    const key = randomUUID(),
      book = { title: 'Restore drill', currency: 'CNY' };
    const ledger = (await source.request('POST', '/api/ledgers', book, oldCookie, key)).json()
      .result;
    const bytes = Buffer.from('%PDF-1.4\nrestore drill\n%%EOF');
    const file = {
      name: 'receipt.pdf',
      type: 'application/pdf',
      size: bytes.length,
      dataUrl: 'data:application/pdf;base64,' + bytes.toString('base64'),
    };
    const expense = {
      title: 'Lunch',
      date: '2025-01-01',
      amountCents: 1250,
      payerMemberId: 'owner',
      shares: { owner: 1250 },
      receipts: [file],
    };
    await source.request(
      'POST',
      `/api/ledgers/${ledger}/commands`,
      { type: 'addExpense', args: [expense] },
      oldCookie,
    );
    const route = `/api/ledgers/${ledger}/statement-links/owner`;
    const oldLink = (await source.request('POST', route, {}, oldCookie)).json();
    const commands = `/api/ledgers/${ledger}/commands`;
    async function command(app, cookie, type, ...args) {
      return (await app.request('POST', commands, { type, args }, cookie)).json().result;
    }
    const guest = { email: 'guest@example.test', displayName: 'Guest', password: randomUUID() };
    const guestSignup = await source.request('POST', '/api/auth/register', guest);
    const guestCookie = guestSignup.headers['set-cookie'].split(';')[0];
    const guestId = guestSignup.json().user.uid;
    const member = await command(source, oldCookie, 'addMember', guest.displayName);
    const oldInvite = await command(source, oldCookie, 'createInvite', member);
    const invitePath = (token) => `/api/invites/${token}`;
    const inviteCommand = (token) => invitePath(token) + '/commands';
    await source.request('POST', inviteCommand(oldInvite), { type: 'claim' }, guestCookie);
    const joined = { email: 'joined@example.test', displayName: 'Member', password: randomUUID() };
    const joinedSignup = await source.request('POST', '/api/auth/register', joined);
    const joinedCookie = joinedSignup.headers['set-cookie'].split(';')[0];
    const joinedMember = await command(source, oldCookie, 'addMember', joined.displayName);
    const acceptedInvite = await command(source, oldCookie, 'createInvite', joinedMember);
    await source.request('POST', inviteCommand(acceptedInvite), { type: 'claim' }, joinedCookie);
    await source.request(
      'POST',
      inviteCommand(acceptedInvite),
      { type: 'approve', uid: joinedSignup.json().user.uid },
      oldCookie,
    );
    const snapshot = (
      await source.request('GET', `/api/ledgers/${ledger}`, undefined, oldCookie)
    ).json();
    await source.request('POST', '/api/statement/view', { token: oldLink.token });

    const archive = join(directory, 'legacy full.dump');
    run('pg_dump', ['--format=custom', '--file', archive, 'source_test']);
    await command(source, oldCookie, 'revokeInvite', oldInvite);
    await source.request('POST', route + '/revoke', { linkId: oldLink.link.id }, oldCookie);
    await source.request('POST', '/api/auth/logout', {}, oldCookie);
    run(process.execPath, [restore, archive, 'restored_test']);
    const saved = await open('restored_test');
    await saved.request('GET', '/api/ledgers', undefined, oldCookie, undefined, 401);
    await saved.request(
      'POST',
      '/api/statement/view',
      { token: oldLink.token },
      '',
      undefined,
      404,
    );
    const login = await saved.request('POST', '/api/auth/login', account);
    const cookie = login.headers['set-cookie'].split(';')[0];
    assert.equal(snapshot.invites.find((invite) => invite.id === oldInvite).status, 'open');
    assert.deepEqual(
      (await saved.request('GET', `/api/ledgers/${ledger}`, undefined, cookie)).json(),
      {
        ...snapshot,
        invites: snapshot.invites.map((invite) =>
          invite.id === oldInvite ? { ...invite, status: 'revoked' } : invite,
        ),
      },
    );
    const guestLogin = await saved.request('POST', '/api/auth/login', guest);
    const guestSession = guestLogin.headers['set-cookie'].split(';')[0];
    await saved.request('GET', invitePath(oldInvite), undefined, guestSession, undefined, 400);
    await saved.request(
      'POST',
      inviteCommand(oldInvite),
      { type: 'claim' },
      guestSession,
      undefined,
      400,
    );
    await saved.request(
      'POST',
      inviteCommand(oldInvite),
      { type: 'approve', uid: guestId },
      cookie,
      undefined,
      400,
    );
    await saved.request('GET', `/api/ledgers/${ledger}`, undefined, guestSession, undefined, 403);
    const joinedLogin = await saved.request('POST', '/api/auth/login', joined);
    const memberSession = joinedLogin.headers['set-cookie'].split(';')[0];
    await saved.request('GET', `/api/ledgers/${ledger}`, undefined, memberSession);
    assert.equal(
      (await saved.request('GET', invitePath(acceptedInvite), undefined, memberSession)).json()
        .alreadyMember,
      true,
    );
    const freshInvite = await command(saved, cookie, 'createInvite', member);
    await saved.request('POST', inviteCommand(freshInvite), { type: 'claim' }, guestSession);
    const receipt = snapshot.expenses[0].receipts[0];
    assert.deepEqual(
      (await saved.request('GET', receipt.url, undefined, cookie)).rawPayload,
      bytes,
    );
    // Retrying a known financial command after login reuses its original result.
    assert.equal(
      (await saved.request('POST', '/api/ledgers', book, cookie, key)).json().result,
      ledger,
    );
    assert.equal((await saved.request('GET', '/api/ledgers', undefined, cookie)).json().length, 1);
    const fresh = (await saved.request('POST', route, {}, cookie)).json();
    await saved.request('POST', '/api/statement/view', { token: fresh.token });
    // Never overwrite a populated destination or invalidate its new grants.
    const repeated = spawnSync(process.execPath, [restore, archive, 'restored_test'], {
      env,
      windowsHide: true,
    });
    assert.equal(repeated.status, 1);
    assert.doesNotMatch(repeated.stderr.toString(), /Restore incomplete/);
    await saved.request('GET', '/api/ledgers', undefined, cookie);
    await saved.request('POST', '/api/statement/view', { token: fresh.token });

    // Model a broken old archive that fails the current receipt constraint.
    await source.pool.query('ALTER TABLE bs_receipts DROP CONSTRAINT bs_receipts_bytes_check');
    await source.pool.query("UPDATE bs_receipts SET bytes = decode('', 'hex')");
    const damaged = join(directory, 'damaged.dump');
    run('pg_dump', ['--format=custom', '--file', damaged, 'source_test']);
    const incomplete = spawnSync(process.execPath, [restore, damaged, 'incomplete_test'], {
      env,
      windowsHide: true,
    });
    assert.equal(incomplete.status, 1);
    assert.match(
      incomplete.stderr.toString(),
      /Restore incomplete: keep incomplete_test offline.*new database name/,
    );

    // Retry a good archive under a fresh name. Exercise both the recommended dump options and an older installation
    // whose schema did not yet have personal links.
    for (const [target, exclude] of [
      ['filtered_test', '--exclude-table-data=public.bs_statement_links'],
      ['before_sharing_test', '--exclude-table=public.bs_statement_links'],
    ]) {
      const dump = join(directory, target + '.dump');
      run('pg_dump', [
        '--format=custom',
        '--file',
        dump,
        '--exclude-table-data=public.bs_sessions',
        exclude,
        'restored_test',
      ]);
      run(process.execPath, [restore, dump, target]);
      const result = await open(target);
      await result.request('GET', '/api/ledgers', undefined, cookie, undefined, 401);
      await result.request(
        'POST',
        '/api/statement/view',
        { token: fresh.token },
        '',
        undefined,
        404,
      );
      const freshLogin = await result.request('POST', '/api/auth/login', account);
      const session = freshLogin.headers['set-cookie'].split(';')[0];
      assert.equal(
        (await result.request('GET', `/api/ledgers/${ledger}`, undefined, session)).json().expenses
          .length,
        1,
      );
      assert.deepEqual((await result.request('GET', route, undefined, session)).json(), {
        link: null,
      });
      await result.request(
        'POST',
        inviteCommand(freshInvite),
        { type: 'approve', uid: guestId },
        session,
        undefined,
        400,
      );
    }
    await saved.request(
      'POST',
      inviteCommand(freshInvite),
      { type: 'approve', uid: guestId },
      cookie,
    );
    await saved.request('GET', `/api/ledgers/${ledger}`, undefined, guestSession);
  } finally {
    for (const { app, pool } of applications) {
      await app.close();
      await pool.end();
    }
    if (started) run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
    const path = await realpath(directory);
    assert.equal(dirname(path), parent);
    assert.ok(basename(path).startsWith('bs-restore-drill-'));
    await rm(path, { recursive: true, force: true, maxRetries: 3 });
  }
});
