/**
 * 本地 CA 与局域网 HTTPS 证书（对齐 app/mobile/ca.py）。
 * 根证书 10 年；站点证书 1 年，SAN 覆盖本机局域网 IP，IP 变化时自动重签。
 */
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as forge from "node-forge";
import { TLS_DIR } from "./common.ts";

export const CA_CERT = join(TLS_DIR, "ca.pem");
export const CA_KEY = join(TLS_DIR, "ca.key");
export const SRV_CERT = join(TLS_DIR, "server.pem");
export const SRV_KEY = join(TLS_DIR, "server.key");
const CA_NAME = "Galgame Monster Mobile CA";
const DAY = 86400_000;

function writeAtomic(path: string, data: string | Uint8Array): void {
  const tmp = path + ".tmp";
  if (typeof data === "string") writeFileSync(tmp, data, "utf8");
  else writeFileSync(tmp, data);
  renameSync(tmp, path);
}

function loadCert(path: string): forge.pki.Certificate | null {
  try {
    return forge.pki.certificateFromPem(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function loadKey(path: string): forge.pki.rsa.PrivateKey | null {
  try {
    return forge.pki.privateKeyFromPem(readFileSync(path, "utf8")) as forge.pki.rsa.PrivateKey;
  } catch {
    return null;
  }
}

function serial(): string {
  let hex = forge.random.getBytesSync(16);
  // 保证最高位为 0，序列号保持正数
  const first = hex.charCodeAt(0);
  if (first & 0x80) hex = String.fromCharCode(first & 0x7f) + hex.slice(1);
  return forge.util.bytesToHex(hex);
}

function commonName(cert: forge.pki.Certificate): string {
  const field = cert.subject.getField("CN");
  return String(field ? field.value : "");
}

function newKey(): forge.pki.rsa.KeyPair {
  return forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
}

/** 返回 [caCert, caKey]；不存在则生成。 */
export function ensureCa(): [forge.pki.Certificate, forge.pki.rsa.PrivateKey] {
  mkdirSync(TLS_DIR, { recursive: true });
  const cert = loadCert(CA_CERT);
  const key = loadKey(CA_KEY);
  if (cert && key) return [cert, key];

  const keys = newKey();
  const now = Date.now();
  const certNew = forge.pki.createCertificate();
  certNew.publicKey = keys.publicKey;
  certNew.serialNumber = serial();
  certNew.validity.notBefore = new Date(now - DAY);
  certNew.validity.notAfter = new Date(now + 3650 * DAY);
  const attrs = [{ name: "commonName", value: CA_NAME }];
  certNew.setSubject(attrs);
  certNew.setIssuer(attrs);
  certNew.setExtensions([
    { name: "basicConstraints", cA: true, pathLenConstraint: 0, critical: true },
    {
      name: "keyUsage", digitalSignature: true, keyCertSign: true, cRLSign: true,
      critical: true,
    },
    { name: "subjectKeyIdentifier" },
  ]);
  certNew.sign(keys.privateKey, forge.md.sha256.create());
  writeAtomic(CA_KEY, forge.pki.privateKeyToPem(keys.privateKey));
  writeAtomic(CA_CERT, forge.pki.certificateToPem(certNew));
  return [certNew, keys.privateKey];
}

function sanValues(ips: unknown): Array<Record<string, unknown>> {
  const values: Array<Record<string, unknown>> = [
    { type: 2, value: "localhost" },
    { type: 7, ip: "127.0.0.1" },
  ];
  const seen = new Set(["127.0.0.1"]);
  for (const raw of Array.isArray(ips) ? ips : []) {
    const ip = String(raw ?? "").trim();
    if (!ip || seen.has(ip)) continue;
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) continue;
    seen.add(ip);
    values.push({ type: 7, ip });
  }
  return values;
}

function certCovers(cert: forge.pki.Certificate, ips: unknown): boolean {
  const ext = cert.getExtension("subjectAltName") as unknown as {
    altNames?: Array<{ type: number; ip?: string }>;
  } | undefined;
  if (!ext || !Array.isArray(ext.altNames)) return false;
  const have = new Set(ext.altNames.filter((v) => v.type === 7).map((v) => String(v.ip ?? "")));
  for (const wanted of sanValues(ips)) {
    if (wanted.type === 7 && !have.has(String(wanted.ip))) return false;
  }
  return true;
}

/** 确保站点证书覆盖给定 IP；返回 [certPath, keyPath]。 */
export function ensureServerCert(ips: unknown): [string, string] {
  const [caCert, caKey] = ensureCa();
  const values = sanValues(ips);
  let cert = loadCert(SRV_CERT);
  let key = loadKey(SRV_KEY);
  const now = Date.now();
  if (cert && key) {
    const fresh = cert.validity.notAfter.getTime() > now + 7 * DAY
      && commonName(cert) !== "" // 证书可解析
      && String((cert.issuer.getField("CN")?.value ?? "")) === String(caCert.subject.getField("CN")?.value ?? "")
      && certCovers(cert, ips);
    if (fresh) return [SRV_CERT, SRV_KEY];
  }
  key = key ?? newKey().privateKey;
  const certNew = forge.pki.createCertificate();
  certNew.publicKey = forge.pki.setRsaPublicKey(key.n, key.e);
  certNew.serialNumber = serial();
  certNew.validity.notBefore = new Date(now - DAY);
  certNew.validity.notAfter = new Date(now + 397 * DAY);
  certNew.setSubject([{ name: "commonName", value: "Galgame Monster" }]);
  certNew.setIssuer([{ name: "commonName", value: CA_NAME }]);
  certNew.setExtensions([
    { name: "subjectAltName", altNames: values },
    { name: "basicConstraints", cA: false, critical: true },
    {
      name: "keyUsage", digitalSignature: true, keyEncipherment: true, critical: true,
    },
    { name: "extKeyUsage", serverAuth: true },
  ]);
  certNew.sign(caKey, forge.md.sha256.create());
  writeAtomic(SRV_KEY, forge.pki.privateKeyToPem(key));
  writeAtomic(SRV_CERT, forge.pki.certificateToPem(certNew));
  return [SRV_CERT, SRV_KEY];
}

function pemToDer(pem: string): Buffer {
  const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  return Buffer.from(forge.util.decode64(body), "binary");
}

function fingerprintOf(cert: forge.pki.Certificate): string {
  const digest = createHash("sha256").update(pemToDer(forge.pki.certificateToPem(cert)))
    .digest("hex").toUpperCase();
  return digest.match(/.{2}/g)?.join(":") ?? "";
}

/** 根证书指纹（SHA-256，冒号分隔大写十六进制）。 */
export function caFingerprint(): string {
  const [cert] = ensureCa();
  return fingerprintOf(cert);
}

/** 已生成过根证书时返回指纹；没有就返回空串（不触发证书生成）。 */
export function existingFingerprint(): string {
  const cert = existsSync(CA_CERT) ? loadCert(CA_CERT) : null;
  return cert ? fingerprintOf(cert) : "";
}

export function caPem(): string {
  const [cert] = ensureCa();
  return forge.pki.certificateToPem(cert);
}

/** Bun.serve 的 TLS 参数（证书 / 私钥 PEM）。 */
export function tlsOptions(ips: unknown): { cert: string; key: string } {
  const [certPath, keyPath] = ensureServerCert(ips);
  return {
    cert: readFileSync(certPath, "utf8"),
    key: readFileSync(keyPath, "utf8"),
  };
}
