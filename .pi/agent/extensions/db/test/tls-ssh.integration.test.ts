import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createPostgresSession } from '../drivers/postgres.ts';
import { openTunnel } from '../ssh.ts';
import { loadTlsFiles } from '../tls.ts';

const exec = promisify(execFile);
const enabled = process.env.PI_DB_TLS_SSH === '1';

async function run(command: string, args: string[]): Promise<string> {
  const result = await exec(command, args, { maxBuffer: 4 * 1024 * 1024 });
  return result.stdout.trim();
}

async function docker(args: string[]): Promise<string> {
  return await run('docker', args);
}

async function waitFor(check: () => Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      if (await check()) return;
    } catch {
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('TLS Postgres through a pinned SSH tunnel', { skip: !enabled }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-db-tls-ssh-'));
  const suffix = `${process.pid}-${Date.now()}`;
  const postgres = `pi-db-tls-pg-${suffix}`;
  const sshd = `pi-db-tls-ssh-${suffix}`;
  const image = `pi-db-sshd:${suffix}`;
  try {
    const certs = join(root, 'certs');
    await mkdir(certs);
    await chmod(certs, 0o755);
    await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(certs, 'server.key'), '-out', join(certs, 'server.crt'), '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost']);
    await chmod(join(certs, 'server.key'), 0o600);
    await writeFile(join(certs, 'client-ca.crt'), await readFile(join(certs, 'server.crt')));
    await chmod(join(certs, 'client-ca.crt'), 0o644);
    await docker(['run', '-d', '--rm', '--name', postgres, '-e', 'POSTGRES_PASSWORD=pi_test_pw', '-e', 'POSTGRES_DB=pi_db', '-p', '127.0.0.1::5432', '-v', `${certs}:/certs:rw`, 'postgres:16-alpine', 'sh', '-c', 'chown postgres:postgres /certs/server.crt /certs/server.key && chmod 600 /certs/server.key && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/certs/server.crt -c ssl_key_file=/certs/server.key']);
    await waitFor(async () => (await exec('docker', ['exec', postgres, 'pg_isready', '-U', 'postgres', '-d', 'pi_db'])).stdout.includes('accepting connections'), 'TLS Postgres');

    const ssh = join(root, 'ssh');
    await mkdir(ssh);
    await run('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', join(ssh, 'client_key'), '-q']);
    await run('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', join(ssh, 'host_key'), '-q']);
    await writeFile(join(ssh, 'authorized_keys'), await run('cat', [join(ssh, 'client_key.pub')]));
    await writeFile(join(ssh, 'sshd_config'), 'Port 22\nHostKey /etc/ssh/ssh_host_ed25519_key\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nPubkeyAuthentication yes\nPermitRootLogin no\nAllowTcpForwarding yes\nGatewayPorts no\nPermitOpen any\n');
    await writeFile(join(ssh, 'Dockerfile'), 'FROM alpine:3.20\nRUN apk add --no-cache openssh\nRUN adduser -D -h /home/tunnel tunnel && passwd -u tunnel || true\nRUN mkdir -p /home/tunnel/.ssh && chmod 700 /home/tunnel/.ssh\nCOPY authorized_keys /home/tunnel/.ssh/authorized_keys\nCOPY host_key /etc/ssh/ssh_host_ed25519_key\nCOPY sshd_config /etc/ssh/sshd_config\nRUN chown -R tunnel:tunnel /home/tunnel/.ssh && chmod 600 /home/tunnel/.ssh/authorized_keys /etc/ssh/ssh_host_ed25519_key && mkdir -p /run/sshd\nEXPOSE 22\nCMD ["/usr/sbin/sshd", "-D", "-e"]\n');
    await docker(['build', '-t', image, ssh]);
    await docker(['run', '-d', '--rm', '--name', sshd, '-p', '127.0.0.1::22', image]);
    await waitFor(async () => (await docker(['port', sshd, '22/tcp'])).length > 0, 'sshd');
    const sshPort = Number(/:(\d+)$/.exec(await docker(['port', sshd, '22/tcp']))?.[1]);
    assert.equal(Number.isSafeInteger(sshPort), true);

    const postgresIp = await docker(['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', postgres]);
    const fingerprint = (await run('ssh-keygen', ['-lf', join(ssh, 'host_key.pub')])).split(/\s+/)[1];
    assert.match(fingerprint, /^SHA256:/);
    const ctx = { mode: 'rpc', hasUI: true } as unknown as Parameters<typeof openTunnel>[4];
    const sshProfile = {
      name: 'bastion', source: 'global' as const, host: '127.0.0.1', port: sshPort, username: 'tunnel',
      auth: { type: 'privateKey' as const, privateKeyPath: join(ssh, 'client_key') },
      hostKey: fingerprint, connectTimeoutMs: 15000, keepaliveIntervalMs: 30000,
    };
    const tunnel = await openTunnel(sshProfile, postgresIp, 5432, join(ssh, 'known_hosts.json'), ctx);
    try {
      const tls = await loadTlsFiles({ caFile: join(certs, 'client-ca.crt'), serverName: 'localhost' });
      const profile = { name: 'secure', source: 'global' as const, engine: 'postgres' as const, host: postgresIp, port: 5432, database: 'pi_db', username: 'postgres', password: 'pi_test_pw', readOnly: false, idleTimeoutMinutes: 5 };
      const session = await createPostgresSession(profile, '127.0.0.1', tunnel.port, tls);
      assert.deepEqual((await session.queryPage('SELECT 1 AS secure', 1, new AbortController().signal)).rows, [{ secure: 1 }]);
      await session.close();
      const plaintext = await createPostgresSession(profile, '127.0.0.1', tunnel.port, undefined);
      assert.deepEqual((await plaintext.queryPage('SELECT 1 AS plaintext', 1, new AbortController().signal)).rows, [{ plaintext: 1 }]);
      await plaintext.close();
    } finally {
      await tunnel.close();
    }

    await assert.rejects(() => openTunnel({ ...sshProfile, hostKey: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }, postgresIp, 5432, join(ssh, 'known_hosts.json'), ctx), /host key mismatch/);

    const promptKnown = join(ssh, 'prompt-known_hosts.json');
    const promptCtx = { mode: 'tui', hasUI: true, ui: { confirm: async () => true } } as unknown as Parameters<typeof openTunnel>[4];
    const trusted = await openTunnel({ ...sshProfile, hostKey: undefined }, postgresIp, 5432, promptKnown, promptCtx);
    assert.equal(trusted.closed, false);
    await trusted.close();
    assert.equal(trusted.closed, true);
    const stored = JSON.parse(await readFile(promptKnown, 'utf8')) as { hosts?: { [key: string]: string } };
    assert.equal(stored.hosts?.[`127.0.0.1:${sshPort}`], fingerprint);
  } finally {
    await docker(['rm', '-f', postgres, sshd]).catch(() => '');
    await docker(['rmi', image]).catch(() => '');
    await rm(root, { recursive: true, force: true });
  }
});
