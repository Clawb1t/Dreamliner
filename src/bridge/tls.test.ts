import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createSelfSignedCertificate, loadBridgeTls } from "./tls.js";

/** Same check the website makes: trust only the pinned certificate, then compare it exactly. */
function requestPinned(port: number, pinBase64: string): Promise<string> {
  const pinned = Buffer.from(pinBase64, "base64");
  const ca = `-----BEGIN CERTIFICATE-----\n${pinBase64.match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`;
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: "127.0.0.1",
        port,
        path: "/",
        ca,
        agent: false,
        checkServerIdentity: (_host, cert) =>
          cert.raw.equals(pinned) ? undefined : new Error("Bridge certificate does not match the pinned one"),
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve(body));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("bridge TLS", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bridge-tls-"));
  const previous = { ...process.env };
  after(() => {
    process.env = previous;
    rmSync(dir, { recursive: true, force: true });
  });

  it("makes a valid self-signed certificate that matches its key", () => {
    const { cert } = createSelfSignedCertificate("Test bridge", 10, new Date("2026-12-01T00:00:00Z"));
    const x509 = new X509Certificate(cert);
    assert.equal(x509.subject, "CN=Test bridge");
    assert.equal(x509.issuer, "CN=Test bridge");
    assert.equal(x509.ca, true);
    assert.ok(x509.verify(x509.publicKey), "self-signature verifies");
  });

  it("uses GeneralizedTime for dates from 2050", () => {
    const { cert } = createSelfSignedCertificate("Far", 30, new Date("2055-01-01T00:00:00Z"));
    assert.match(new X509Certificate(cert).validTo, /2055/);
  });

  it("is off unless DASHBOARD_BRIDGE_TLS is on", () => {
    delete process.env.DASHBOARD_BRIDGE_TLS;
    assert.equal(loadBridgeTls(dir), null);
  });

  it("generates once, then reuses the stored certificate", () => {
    process.env.DASHBOARD_BRIDGE_TLS = "on";
    delete process.env.DASHBOARD_BRIDGE_TLS_CERT;
    delete process.env.DASHBOARD_BRIDGE_TLS_KEY;
    const first = loadBridgeTls(dir)!;
    assert.equal(first.source, "generated");
    const second = loadBridgeTls(dir)!;
    assert.equal(second.source, "stored");
    assert.equal(second.pin, first.pin);
    assert.equal(readFileSync(path.join(dir, "cert.pem"), "utf8"), first.cert);
  });

  it("refuses half-configured or mismatched env certificates", () => {
    process.env.DASHBOARD_BRIDGE_TLS = "on";
    const a = createSelfSignedCertificate();
    const b = createSelfSignedCertificate();
    process.env.DASHBOARD_BRIDGE_TLS_CERT = a.cert;
    delete process.env.DASHBOARD_BRIDGE_TLS_KEY;
    assert.throws(() => loadBridgeTls(dir), /both/);
    process.env.DASHBOARD_BRIDGE_TLS_KEY = b.key;
    assert.throws(() => loadBridgeTls(dir), /don't match/);
    process.env.DASHBOARD_BRIDGE_TLS_KEY = a.key.replace(/\n/g, "\\n"); // one-line env form
    assert.equal(loadBridgeTls(dir)!.source, "env");
    delete process.env.DASHBOARD_BRIDGE_TLS_CERT;
    delete process.env.DASHBOARD_BRIDGE_TLS_KEY;
  });

  it("a pinned client connects, and rejects any other certificate", async () => {
    const served = createSelfSignedCertificate();
    const server = https.createServer({ cert: served.cert, key: served.key }, (_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const pin = new X509Certificate(served.cert).raw.toString("base64");
      assert.equal(await requestPinned(port, pin), "ok");
      const other = new X509Certificate(createSelfSignedCertificate().cert).raw.toString("base64");
      await assert.rejects(requestPinned(port, other));
    } finally {
      server.close();
    }
  });
});
