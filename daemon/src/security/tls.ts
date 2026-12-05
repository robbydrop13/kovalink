import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { X509Certificate } from 'node:crypto';
import { logger } from '../logger.js';
import { tailscaleBin } from '../net/tailscale.js';
import { paths } from '../paths.js';

/** A12 : reemission a moins de 30 jours de l'expiration, verifiee une fois par jour. */
export const RENEW_BELOW_DAYS = 30;
export const CERT_CHECK_INTERVAL_MS = 24 * 3_600_000;

/** Echec de mise en place du certificat, avec un message directement actionnable. */
export class CertificateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CertificateError';
  }
}

export interface TlsMaterial {
  key: Buffer;
  cert: Buffer;
}

function daysUntilExpiry(certPath: string): number {
  try {
    const cert = new X509Certificate(readFileSync(certPath));
    return (Date.parse(cert.validTo) - Date.now()) / 86_400_000;
  } catch {
    return -1;
  }
}

/**
 * Vrai quand le certificat sur disque couvre bien `tsDns`.
 *
 * Un certificat non expire n'est pas pour autant le bon : il porte le nom MagicDNS
 * pour lequel il a ete emis. Changer de Mac (ou renommer celui-ci) change ce nom, et
 * `tailscale cert` ne repasse jamais par la seule condition d'expiration — le daemon
 * demarrait sans rien dire et continuait de servir l'ancien nom, injoignable sous le
 * nouveau. `checkHost` lit les SAN, pas seulement le CN.
 */
export function coversName(certPath: string, tsDns: string): boolean {
  try {
    return new X509Certificate(readFileSync(certPath)).checkHost(tsDns) !== undefined;
  } catch {
    return false;
  }
}

/** Date d'expiration ISO du certificat sur disque, `null` s'il est illisible. */
export function certExpiresAt(certPath = paths.certFile()): string | null {
  try {
    return new Date(Date.parse(new X509Certificate(readFileSync(certPath)).validTo)).toISOString();
  } catch {
    return null;
  }
}

/** Vrai quand le materiel a change : cle ou certificat. */
export function sameMaterial(a: TlsMaterial, b: TlsMaterial): boolean {
  return a.key.equals(b.key) && a.cert.equals(b.cert);
}

/**
 * TLS par certificat `tailscale cert` sur le nom MagicDNS (A12).
 *
 * Let's Encrypt, publiquement valide, valide par la chaine de confiance systeme d'iOS :
 * plus d'epinglage SPKI, plus de module natif Swift, `fetch` et `WebSocket` standards.
 * La cle privee n'est jamais regeneree, `tailscale cert` la reutilise.
 */
export interface EnsureOptions {
  /** Binaire `tailscale` (tests). Par defaut, celui trouve sur la machine. */
  bin?: string | null;
  /** Seuil de reemission en jours (tests). Par defaut `RENEW_BELOW_DAYS`. */
  renewBelowDays?: number;
}

export function ensureCertificate(tsDns: string, force = false, opts: EnsureOptions = {}): TlsMaterial {
  mkdirSync(paths.certDir(), { recursive: true, mode: 0o700 });
  const certPath = paths.certFile();
  const keyPath = paths.keyFile();

  const wrongName = existsSync(certPath) && !coversName(certPath, tsDns);
  const daysLeft = existsSync(certPath) ? daysUntilExpiry(certPath) : -1;
  const needs = force || !existsSync(certPath) || wrongName || daysLeft < (opts.renewBelowDays ?? RENEW_BELOW_DAYS);
  // Un certificat encore valide pour ce nom suffit a servir : un renouvellement anticipe
  // qui echoue ne doit pas arreter le daemon (05/12/2026 : `tailscale cert` refusait le
  // nom, le certificat valait encore 22 jours, kovalinkd sortait en 3 toutes les 10 s et
  // le pont Slack, jamais connecte, a perdu un @kova de Robin).
  const usable = existsSync(certPath) && existsSync(keyPath) && !wrongName && daysLeft > 0;
  if (needs) {
    if (wrongName) {
      logger.info('certificat emis pour un autre nom, reemission', { tsDns });
    }
    const bin = opts.bin === undefined ? tailscaleBin() : opts.bin;
    if (!bin) {
      if (usable) {
        logger.warn('tailscale introuvable, certificat actuel conserve', { tsDns, daysLeft: Math.floor(daysLeft) });
        return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
      }
      throw new CertificateError(
        [
          'Tailscale est introuvable sur cette machine.',
          'Installe Tailscale, connecte le, puis relance kovalinkd.',
        ].join(' '),
      );
    }
    logger.info('emission du certificat tailscale', { tsDns });
    try {
      execFileSync(bin, ['cert', '--cert-file', certPath, '--key-file', keyPath, tsDns], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      // Cas le plus frequent, mesure sur le tailnet de Robin : la fonction HTTPS du
      // tailnet n'est pas activee. Le message doit dire quoi faire, pas afficher une
      // trace d'appel.
      const stderr = String((e as { stderr?: unknown }).stderr ?? '').trim();
      const hint = /does not support getting TLS certs|HTTPS/i.test(stderr)
        ? [
            `Les certificats HTTPS ne sont pas actives pour ce tailnet.`,
            `Ouvre https://login.tailscale.com/admin/dns, active HTTPS Certificates,`,
            `puis relance kovalinkd.`,
          ].join(' ')
        : `Verifie que ${tsDns} est bien le nom MagicDNS de ce Mac (tailscale status).`;
      const message = `tailscale cert a echoue pour ${tsDns}. ${hint}${stderr ? ` Detail : ${stderr}` : ''}`;
      if (!usable) throw new CertificateError(message);
      logger.warn('renouvellement du certificat en echec, certificat actuel conserve', {
        tsDns,
        daysLeft: Math.floor(daysLeft),
        err: message,
      });
    }
  }

  if (statSync(keyPath).mode & 0o077) {
    logger.warn('la cle TLS n est pas en 0600', { keyPath });
  }
  return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

/** Delai entre deux essais du certificat Tailscale quand le daemon a demarre sans. */
export const CERT_RETRY_MS = 60_000;

/**
 * Certificat auto-signe de la seule loopback (127.0.0.1, ::1, localhost), emis une fois
 * par `openssl` et garde dans le dossier des certificats. Sert quand le certificat
 * Tailscale manque ou porte le nom d'un autre tailnet : le daemon demarre quand meme,
 * ecoute en local et garde le pont Slack (05/12/2026 : Mac sur le tailnet lempire.co,
 * 155 sorties en 3, un @kova de Robin perdu). Ne sert jamais sur une adresse Tailscale.
 */
export function loopbackCertificate(opts: { openssl?: string } = {}): TlsMaterial {
  mkdirSync(paths.certDir(), { recursive: true, mode: 0o700 });
  const certPath = join(paths.certDir(), 'loopback.crt');
  const keyPath = join(paths.certDir(), 'loopback.key');
  if (!(existsSync(certPath) && existsSync(keyPath) && daysUntilExpiry(certPath) > 1)) {
    execFileSync(
      opts.openssl ?? '/usr/bin/openssl',
      [
        'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
        '-keyout', keyPath, '-out', certPath, '-days', '3650', '-subj', '/CN=localhost',
        '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1,IP:0:0:0:0:0:0:0:1',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 },
    );
    chmodSync(keyPath, 0o600);
  }
  return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
}
