import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

process.env['KOVALINK_HOME'] = mkdtempSync(join(tmpdir(), 'kovalink-tls-'));
process.env['KOVALINK_QUIET'] = '1';

const { coversName, ensureCertificate, waitForCertificate, CertificateError } = await import('../src/security/tls.js');
const { paths } = await import('../src/paths.js');

/** Auto-signe, CN et SAN `example-mac.tail0000.ts.net`, expire en 2126. */
const CERT = fileURLToPath(new URL('../../test/fixtures/cert-example-mac.crt', import.meta.url));

describe('coversName', () => {
  it('reconnait le nom pour lequel le certificat a ete emis', () => {
    assert.equal(coversName(CERT, 'example-mac.tail0000.ts.net'), true);
  });

  it("refuse le nom d'une autre machine du meme tailnet", () => {
    // Le cas du changement de Mac : meme tailnet, nom voisin, certificat inutilisable.
    assert.equal(coversName(CERT, 'example-mac-1.tail0000.ts.net'), false);
  });

  it('refuse un certificat absent ou illisible plutot que de lever', () => {
    assert.equal(coversName(join(tmpdir(), 'kovalink-absent.pem'), 'example-mac.tail0000.ts.net'), false);
  });
});

/** `tailscale` qui refuse le nom, comme le 05/12/2026 a 08:12 (tailnet bascule). */
function failingTailscale(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kovalink-ts-'));
  const bin = join(dir, 'tailscale');
  writeFileSync(
    bin,
    '#!/bin/sh\necho \'500 Internal Server Error: invalid domain "example-mac.tail0000.ts.net"; must be one of ["example-mac.tail9999.ts.net"]\' >&2\nexit 1\n',
  );
  chmodSync(bin, 0o755);
  return bin;
}

function installCert(): void {
  mkdirSync(paths.certDir(), { recursive: true });
  copyFileSync(CERT, paths.certFile());
  writeFileSync(paths.keyFile(), 'cle de test', { mode: 0o600 });
}

describe('ensureCertificate: renouvellement en echec', () => {
  it('garde le certificat encore valide au lieu de lever (le daemon ne sort plus en 3)', () => {
    installCert();
    // Seuil immense : la reemission est tentee, comme a 22 jours de l'expiration le 05/12.
    const tls = ensureCertificate('example-mac.tail0000.ts.net', false, { bin: failingTailscale(), renewBelowDays: 1e9 });
    assert.equal(tls.key.toString(), 'cle de test');
  });

  it('leve toujours sans certificat utilisable', () => {
    rmSync(paths.certDir(), { recursive: true, force: true });
    assert.throws(
      () => ensureCertificate('example-mac.tail0000.ts.net', false, { bin: failingTailscale() }),
      (e: unknown) => e instanceof CertificateError && /invalid domain/.test((e as Error).message),
    );
  });

  it('leve quand le certificat porte un autre nom', () => {
    installCert();
    assert.throws(() => ensureCertificate('example-mac-1.tail0000.ts.net', false, { bin: failingTailscale() }), CertificateError);
  });
});

describe('waitForCertificate', () => {
  it('reessaie sans quitter, signale chaque echec, rend le certificat des qu il vient', async () => {
    let calls = 0;
    const fails: number[] = [];
    const slept: number[] = [];
    const tls = await waitForCertificate({
      ensure: () => {
        calls++;
        if (calls < 3) throw new CertificateError('tailscale cert a echoue');
        return { key: Buffer.from('k'), cert: Buffer.from('c') };
      },
      onFail: (_err, attempt) => void fails.push(attempt),
      sleep: async (ms) => void slept.push(ms),
      intervalMs: 5,
    });
    assert.equal(tls?.cert.toString(), 'c');
    assert.deepEqual(fails, [1, 2]);
    assert.deepEqual(slept, [5, 5]);
  });

  it('rend null quand l arret est demande', async () => {
    const tls = await waitForCertificate({
      ensure: () => {
        throw new Error('non');
      },
      onFail: () => undefined,
      sleep: async () => undefined,
      stopped: () => true,
    });
    assert.equal(tls, null);
  });
});
