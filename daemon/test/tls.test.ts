import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

process.env['KOVALINK_HOME'] = mkdtempSync(join(tmpdir(), 'kovalink-tls-'));
process.env['KOVALINK_QUIET'] = '1';

const { coversName, ensureCertificate, loopbackCertificate, CertificateError } = await import('../src/security/tls.js');
const { allowedBinds } = await import('../src/security/bind.js');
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

describe('demarrage sur un autre tailnet : loopback seule', () => {
  it('emet un certificat auto-signe pour 127.0.0.1 et ::1, puis le reutilise', () => {
    const a = loopbackCertificate();
    const x = new X509Certificate(a.cert);
    assert.equal(x.checkIP('127.0.0.1'), '127.0.0.1');
    assert.equal(x.checkHost('localhost'), 'localhost');
    assert.equal(x.checkHost('macbook-pro-de-robin.tail3fec.ts.net'), undefined);
    assert.ok(x.checkPrivateKey(createPrivateKey(a.key)));
    assert.ok(loopbackCertificate().cert.equals(a.cert), 'pas de reemission a chaque demarrage');
  });

  it('sans certificat Tailscale, aucune adresse Tailscale n est ecoutee', () => {
    const binds = ['127.0.0.1', '::1', '100.110.189.61', 'fd7a:115c:a1e0::ad39:bd3e'];
    assert.deepEqual(allowedBinds(binds, false), ['127.0.0.1', '::1']);
    assert.deepEqual(allowedBinds(binds, true), binds);
  });
});
