/**
 * HTTPS for the dashboard bridge.
 *
 * The bot runs on a panel host with a bare IP and no domain, so a public CA certificate isn't an
 * option. Instead the bridge uses its own certificate and the website pins it: the site trusts
 * exactly this certificate and nothing else (BOT_BRIDGE_TLS_CERT on the site). That gives the same
 * protection as a CA-issued certificate for this one connection, without a domain or renewals.
 *
 * Turn it on with DASHBOARD_BRIDGE_TLS=on. With DASHBOARD_BRIDGE_TLS_CERT / _KEY unset, a
 * certificate is made on first boot and kept in data/bridge-tls/, so it survives restarts and the
 * pinned value on the site stays valid. Supplying your own (PEM text or a file path) also works,
 * e.g. a Cloudflare Origin certificate behind a proxied domain.
 */
import { X509Certificate, createPrivateKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export type BridgeTls = {
  cert: string;
  key: string;
  /** SHA-256 fingerprint, colon separated (what browsers and `openssl x509 -fingerprint` show). */
  fingerprint256: string;
  /** The certificate as one line of base64 (DER), for the site's BOT_BRIDGE_TLS_CERT. */
  pin: string;
  /** Where it came from, for the boot log. */
  source: "env" | "generated" | "stored";
  validTo: string;
};

// ---------------------------------------------------------------------------------------------
// Minimal DER writer: just enough to build one self-signed X.509 v3 certificate.

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  for (let n = length; n > 0; n >>= 8) bytes.unshift(n & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

const sequence = (...items: Buffer[]) => der(0x30, ...items);
const set = (...items: Buffer[]) => der(0x31, ...items);

function oid(dotted: string): Buffer {
  const parts = dotted.split(".").map(Number);
  const bytes = [parts[0] * 40 + parts[1]];
  for (const part of parts.slice(2)) {
    const chunk: number[] = [part & 0x7f];
    for (let n = part >>> 7; n > 0; n >>>= 7) chunk.unshift((n & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
}

function derTime(date: Date): Buffer {
  const iso = date.toISOString().replace(/[-:T]/g, "").slice(0, 14); // YYYYMMDDHHMMSS
  const year = date.getUTCFullYear();
  // RFC 5280: UTCTime through 2049, GeneralizedTime from 2050.
  return year < 2050 ? der(0x17, Buffer.from(`${iso.slice(2)}Z`)) : der(0x18, Buffer.from(`${iso}Z`));
}

const ECDSA_WITH_SHA256 = "1.2.840.10045.4.3.2";
const COMMON_NAME = "2.5.4.3";
const BASIC_CONSTRAINTS = "2.5.29.19";

/** A self-signed ECDSA P-256 certificate (CA:TRUE, so the site can trust it as its own root). */
export function createSelfSignedCertificate(
  commonName = "Dreamliner bridge",
  days = 3650,
  now = new Date(),
): { cert: string; key: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40; // positive, no leading zero byte
  const name = sequence(set(sequence(oid(COMMON_NAME), der(0x0c, Buffer.from(commonName, "utf8")))));
  const algorithm = sequence(oid(ECDSA_WITH_SHA256));
  const notBefore = new Date(now.getTime() - 60 * 60 * 1000); // an hour back, for clock skew
  const notAfter = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
  const extensions = der(
    0xa3,
    sequence(
      sequence(
        oid(BASIC_CONSTRAINTS),
        der(0x01, Buffer.from([0xff])), // critical
        der(0x04, sequence(der(0x01, Buffer.from([0xff])))), // CA:TRUE
      ),
    ),
  );
  const tbs = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))), // v3
    der(0x02, serial),
    algorithm,
    name,
    sequence(derTime(notBefore), derTime(notAfter)),
    name,
    publicKey.export({ type: "spki", format: "der" }),
    extensions,
  );
  const signature = sign("sha256", tbs, { key: privateKey, dsaEncoding: "der" });
  const certDer = sequence(tbs, algorithm, der(0x03, Buffer.from([0]), signature));
  const body = certDer.toString("base64").match(/.{1,64}/g)!.join("\n");
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

// ---------------------------------------------------------------------------------------------

export function isBridgeTlsEnabled(): boolean {
  const raw = (process.env.DASHBOARD_BRIDGE_TLS ?? "").trim().toLowerCase();
  return raw === "on" || raw === "true" || raw === "1" || raw === "yes";
}

/** An env value is either the PEM itself or a path to a file holding it. */
function readPemSetting(value: string): string {
  const trimmed = value.trim();
  if (trimmed.includes("-----BEGIN")) return trimmed.replace(/\\n/g, "\n");
  return readFileSync(path.resolve(trimmed), "utf8");
}

function describe(cert: string, key: string, source: BridgeTls["source"]): BridgeTls {
  const x509 = new X509Certificate(cert);
  if (!x509.checkPrivateKey(createPrivateKey(key))) {
    throw new Error("Bridge TLS certificate and key don't match");
  }
  return { cert, key, fingerprint256: x509.fingerprint256, pin: x509.raw.toString("base64"), source, validTo: x509.validTo };
}

function isExpiringSoon(cert: string, now = Date.now()): boolean {
  const validTo = Date.parse(new X509Certificate(cert).validTo);
  return !Number.isFinite(validTo) || validTo - now < 30 * 24 * 60 * 60 * 1000;
}

/**
 * The certificate and key the bridge serves, or null when HTTPS is off. Throws when HTTPS is on but
 * the configured certificate can't be used: the bridge must not quietly fall back to plain HTTP.
 */
export function loadBridgeTls(dir = path.resolve("data", "bridge-tls")): BridgeTls | null {
  if (!isBridgeTlsEnabled()) return null;

  const envCert = process.env.DASHBOARD_BRIDGE_TLS_CERT?.trim();
  const envKey = process.env.DASHBOARD_BRIDGE_TLS_KEY?.trim();
  if (envCert || envKey) {
    if (!envCert || !envKey) throw new Error("Set both DASHBOARD_BRIDGE_TLS_CERT and DASHBOARD_BRIDGE_TLS_KEY, or neither");
    return describe(readPemSetting(envCert), readPemSetting(envKey), "env");
  }

  return loadOrCreateSelfSigned(dir);
}

/**
 * A self-signed certificate kept in `dir`, made (or remade when it's near expiry) on demand. Also
 * used by the minigames Activity server, which sits behind Cloudflare in "Full" SSL mode.
 */
export function loadOrCreateSelfSigned(dir: string): BridgeTls {
  const certPath = path.join(dir, "cert.pem");
  const keyPath = path.join(dir, "key.pem");
  if (existsSync(certPath) && existsSync(keyPath)) {
    const cert = readFileSync(certPath, "utf8");
    if (!isExpiringSoon(cert)) return describe(cert, readFileSync(keyPath, "utf8"), "stored");
  }

  const made = createSelfSignedCertificate();
  mkdirSync(dir, { recursive: true });
  writeFileSync(keyPath, made.key, { mode: 0o600 });
  try {
    chmodSync(keyPath, 0o600);
  } catch {
    // Not supported on every file system (e.g. Windows); the file is still only in data/.
  }
  writeFileSync(certPath, made.cert);
  return describe(made.cert, made.key, "generated");
}
