import { webcrypto } from "node:crypto";
import { createInterface } from "node:readline";
import {
  DOMAIN,
  SCHEMA_VERSION,
  myceliumFingerprint,
  signBinding,
  verifyRecord
} from "./transport_binding.mjs";

globalThis.crypto = webcrypto;

const NOW = "2026-11-25T12:00:00Z";
const NAMESPACE = "mycelium:testnet";
const PEER_ID = "12D3KooWTestPeer123";

function readStdin() {
  return new Promise((resolve, reject) => {
    let text = "";
    const input = createInterface({ input: process.stdin });
    input.on("line", (line) => { text += line; });
    input.on("close", () => {
      try {
        resolve(JSON.parse(text));
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function main() {
  const [mode] = process.argv.slice(2);
  if (mode === "generate") {
    const pair = await webcrypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    );
    const publicDer = new Uint8Array(await webcrypto.subtle.exportKey("spki", pair.publicKey));
    let binary = "";
    for (const byte of publicDer) binary += String.fromCharCode(byte);
    const publicKey = btoa(binary);
    const binding = {
      domain: DOMAIN,
      schema_version: SCHEMA_VERSION,
      network_namespace: NAMESPACE,
      mycelium_public_key: publicKey,
      mycelium_fingerprint: await myceliumFingerprint(publicKey, webcrypto),
      peer_id: PEER_ID,
      transport_key_type: "libp2p-ed25519",
      revision: 7,
      issued_at: "2026-11-25T10:00:00Z",
      expires_at: "2026-11-25T20:00:00Z",
      revoked: false,
      address_leases: [{
        type: "multiaddr",
        address: `/ip4/192.0.2.10/tcp/4001/p2p/${PEER_ID}`,
        expires_at: "2026-11-25T19:00:00Z"
      }]
    };
    const record = await signBinding(binding, pair.privateKey, webcrypto);
    process.stdout.write(JSON.stringify(record));
    return;
  }
  if (mode === "verify") {
    const record = await readStdin();
    const result = await verifyRecord(record, {
      expectedNamespace: NAMESPACE,
      highestSeenRevision: 6,
      now: NOW,
      cryptoProvider: webcrypto
    });
    process.stdout.write(JSON.stringify({ revoked: result.revoked }));
    return;
  }
  throw new Error("Usage: node test_interop.mjs generate|verify");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
