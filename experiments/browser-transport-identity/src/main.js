import {
  generateKeyPair,
  privateKeyFromProtobuf,
  privateKeyToProtobuf
} from "@libp2p/crypto/keys";
import { peerIdFromPrivateKey } from "@libp2p/peer-id";
import {
  DOMAIN,
  SCHEMA_VERSION,
  myceliumFingerprint,
  signBinding,
  verifyRecord
} from "../../transport-binding-contract/transport_binding.mjs";
import "./style.css";

const DATABASE_NAME = "browser-transport-identity-experiment";
const DATABASE_VERSION = 1;
const STORE_NAME = "records";
const IDENTITY_RECORD_KEY = "mycelium-p256-test-identity";
const TRANSPORT_KEY_RECORD_KEY = "libp2p-ed25519-private-key-protobuf";
const BINDING_RECORD_KEY = "signed-binding";
const NETWORK_NAMESPACE = "browser-transport-identity-experiment";
const FIXED_ISSUED_AT = "2025-01-01T00:00:00Z";
const FIXED_EXPIRES_AT = "2025-01-01T00:05:00Z";

const fingerprintNode = document.querySelector('[data-testid="mycelium-fingerprint"]');
const peerIdNode = document.querySelector('[data-testid="peer-id"]');
const revisionNode = document.querySelector('[data-testid="binding-revision"]');
const bindingStatusNode = document.querySelector('[data-testid="binding-status"]');
const addressNode = document.querySelector('[data-testid="fixture-address"]');
const statusNode = document.querySelector('[data-testid="app-status"]');
const rotateButton = document.querySelector('[data-testid="rotate-transport"]');

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error ?? new Error("Could not open experiment database"));
  });
}

async function useStore(mode, operation) {
  const database = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, mode);
      const store = transaction.objectStore(STORE_NAME);
      let result;
      try {
        result = operation(store);
      } catch (error) {
        transaction.abort();
        reject(error);
        return;
      }
      transaction.oncomplete = () => resolve(result?.result);
      transaction.onerror = () => reject(transaction.error ?? new Error("Experiment database transaction failed"));
      transaction.onabort = () => reject(transaction.error ?? new Error("Experiment database transaction was aborted"));
    });
  } finally {
    database.close();
  }
}

function readRecord(key) {
  return useStore("readonly", (store) => store.get(key));
}

function writeRecord(key, value) {
  return useStore("readwrite", (store) => store.put(value, key));
}

function deleteRecord(key) {
  return useStore("readwrite", (store) => store.delete(key));
}

function toBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function getMyceliumTestIdentity() {
  const existing = await readRecord(IDENTITY_RECORD_KEY);
  if (existing) return existing;

  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const publicKeyBytes = new Uint8Array(await crypto.subtle.exportKey("spki", keyPair.publicKey));
  const publicKeyBase64 = toBase64(publicKeyBytes);
  const identity = {
    privateKey: keyPair.privateKey,
    publicKeyBase64,
    fingerprint: await myceliumFingerprint(publicKeyBase64)
  };
  await writeRecord(IDENTITY_RECORD_KEY, identity);
  return identity;
}

async function createTransportBinding(identity, peerId, revision) {
  const issuedAt = FIXED_ISSUED_AT;
  const binding = {
    domain: DOMAIN,
    schema_version: SCHEMA_VERSION,
    network_namespace: NETWORK_NAMESPACE,
    mycelium_public_key: identity.publicKeyBase64,
    mycelium_fingerprint: identity.fingerprint,
    peer_id: peerId,
    transport_key_type: "libp2p-ed25519",
    revision,
    issued_at: issuedAt,
    expires_at: FIXED_EXPIRES_AT,
    revoked: false,
    address_leases: [{
      type: "multiaddr",
      address: `/ip4/127.0.0.1/tcp/4001/p2p/${peerId}`,
      expires_at: FIXED_EXPIRES_AT
    }]
  };
  const record = await signBinding(binding, identity.privateKey);
  await writeRecord(BINDING_RECORD_KEY, record);
  return record;
}

async function setupExperiment() {
  const identity = await getMyceliumTestIdentity();
  const previousRecord = await readRecord(BINDING_RECORD_KEY);
  const serializedTransportKey = await readRecord(TRANSPORT_KEY_RECORD_KEY);
  let transportKey;
  let peerId;

  if (serializedTransportKey) {
    transportKey = privateKeyFromProtobuf(new Uint8Array(serializedTransportKey));
    peerId = peerIdFromPrivateKey(transportKey).toString();
    if (previousRecord?.binding.peer_id !== peerId) {
      const revision = (previousRecord?.binding.revision ?? 0) + 1;
      await createTransportBinding(identity, peerId, revision);
    }
  } else {
    transportKey = await generateKeyPair("Ed25519");
    const protobufBytes = privateKeyToProtobuf(transportKey);
    peerId = peerIdFromPrivateKey(transportKey).toString();
    await writeRecord(TRANSPORT_KEY_RECORD_KEY, Array.from(protobufBytes));
    const revision = (previousRecord?.binding.revision ?? 0) + 1;
    await createTransportBinding(identity, peerId, revision);
  }

  const bindingRecord = await readRecord(BINDING_RECORD_KEY);
  await verifyRecord(bindingRecord, {
    expectedNamespace: NETWORK_NAMESPACE,
    highestSeenRevision: bindingRecord.binding.revision - 1,
    now: FIXED_ISSUED_AT
  });

  fingerprintNode.textContent = identity.fingerprint;
  peerIdNode.textContent = peerId;
  revisionNode.textContent = String(bindingRecord.binding.revision);
  bindingStatusNode.textContent = "Verified";
  addressNode.textContent = bindingRecord.binding.address_leases[0].address;
  statusNode.textContent = "Experiment ready. No private key bytes are displayed.";
  rotateButton.disabled = false;
}

rotateButton.addEventListener("click", async () => {
  rotateButton.disabled = true;
  statusNode.textContent = "Rotating transport identity…";
  try {
    await deleteRecord(TRANSPORT_KEY_RECORD_KEY);
    await setupExperiment();
    statusNode.textContent = "Transport identity rotated; the P-256 test identity was preserved.";
  } catch (error) {
    statusNode.textContent = `Setup failed: ${error.message}`;
    bindingStatusNode.textContent = "Verification failed";
  } finally {
    rotateButton.disabled = false;
  }
});

setupExperiment().catch((error) => {
  statusNode.textContent = `Setup failed: ${error.message}`;
  bindingStatusNode.textContent = "Verification failed";
});
