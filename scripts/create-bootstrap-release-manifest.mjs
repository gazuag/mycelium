#!/usr/bin/env node
import { createHash, createPublicKey } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

function usage() {
  process.stdout.write(`Create a root-signed Mycelium bootstrap release-key manifest.

Usage:
  node scripts/create-bootstrap-release-manifest.mjs \\
    --namespace <network-namespace> \\
    --sequence <integer> \\
    --release-public-key <base64-spki-file> \\
    --root-private-key <encrypted-pkcs8-pem-file> \\
    --output <new-manifest-file>

OpenSSL prompts interactively for the encrypted offline root-key passphrase.
The script never accepts a passphrase as an argument or environment variable.
The generated manifest is valid for 30 days and authorizes the release key
for the same period. It refuses to overwrite the output file.
`);
}

function parseArgs(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (name === '--help' || name === '-h') return { help: true };
    if (!['--namespace', '--sequence', '--release-public-key', '--root-private-key', '--output'].includes(name)) {
      throw new Error(`Unknown argument: ${name}`);
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${name}`);
    if (values.has(name)) throw new Error(`Duplicate argument: ${name}`);
    values.set(name, value);
    index += 1;
  }
  for (const required of ['--namespace', '--sequence', '--release-public-key', '--root-private-key', '--output']) {
    if (!values.has(required)) throw new Error(`Missing required argument: ${required}`);
  }
  const sequence = Number(values.get('--sequence'));
  if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error('Sequence must be a non-negative safe integer');
  const namespace = values.get('--namespace');
  if (namespace.length < 1 || namespace.length > 256) throw new Error('Namespace must contain 1-256 characters');
  return {
    namespace,
    sequence,
    releasePublicKeyPath: path.resolve(values.get('--release-public-key')),
    rootPrivateKeyPath: path.resolve(values.get('--root-private-key')),
    outputPath: path.resolve(values.get('--output'))
  };
}

function canonicalJson(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('Only safe integer numbers are allowed in canonical JSON');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  throw new Error('Unsupported canonical JSON value');
}

function derLength(bytes, offset) {
  const first = bytes[offset];
  if (first === undefined) throw new Error('Malformed DER ECDSA signature');
  if (first < 0x80) return { length: first, next: offset + 1 };
  const count = first & 0x7f;
  if (count < 1 || count > 4 || offset + 1 + count > bytes.length) {
    throw new Error('Malformed DER ECDSA signature length');
  }
  let length = 0;
  for (let index = 0; index < count; index += 1) length = (length * 256) + bytes[offset + 1 + index];
  return { length, next: offset + 1 + count };
}

function derInteger(bytes, offset) {
  if (bytes[offset] !== 0x02) throw new Error('Malformed DER ECDSA integer');
  const parsedLength = derLength(bytes, offset + 1);
  const end = parsedLength.next + parsedLength.length;
  if (end > bytes.length) throw new Error('Truncated DER ECDSA integer');
  let value = bytes.subarray(parsedLength.next, end);
  while (value.length > 0 && value[0] === 0) value = value.subarray(1);
  if (value.length > 32) throw new Error('ECDSA P-256 integer exceeds 32 bytes');
  const padded = Buffer.alloc(32);
  value.copy(padded, 32 - value.length);
  return { value: padded, next: end };
}

function derEcdsaToP1363(signature) {
  if (signature[0] !== 0x30) throw new Error('OpenSSL returned a non-DER ECDSA signature');
  const sequenceLength = derLength(signature, 1);
  const sequenceEnd = sequenceLength.next + sequenceLength.length;
  if (sequenceEnd !== signature.length) throw new Error('Malformed DER ECDSA sequence');
  const r = derInteger(signature, sequenceLength.next);
  const s = derInteger(signature, r.next);
  if (s.next !== sequenceEnd) throw new Error('Unexpected data in DER ECDSA signature');
  return Buffer.concat([r.value, s.value]);
}

function base64ToBytes(value) {
  const normalized = value.replace(/\s+/g, '');
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(normalized)) {
    throw new Error('Release public key file is not canonical Base64');
  }
  const bytes = Buffer.from(normalized, 'base64');
  if (bytes.toString('base64') !== normalized) throw new Error('Release public key Base64 is not canonical');
  return bytes;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }
  if (!existsSync(args.releasePublicKeyPath)) throw new Error('Release public-key file does not exist');
  if (!existsSync(args.rootPrivateKeyPath)) throw new Error('Root private-key file does not exist');
  if (existsSync(args.outputPath)) throw new Error('Refusing to overwrite an existing manifest file');

  const publicDer = base64ToBytes(readFileSync(args.releasePublicKeyPath, 'utf8'));
  const releasePublicKey = createPublicKey({ key: publicDer, format: 'der', type: 'spki' });
  if (releasePublicKey.asymmetricKeyType !== 'ec'
    || releasePublicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('Release public key must be P-256 SPKI');
  }
  const keyId = createHash('sha256').update(publicDer).digest('hex');
  const issued = new Date(Math.floor(Date.now() / 1000) * 1000);
  const expires = new Date(issued.getTime() + 30 * 24 * 60 * 60 * 1000);
  const stamp = (date) => date.toISOString().slice(0, 19) + 'Z';
  const payload = {
    domain: 'mycelium.bootstrap-release-key-manifest',
    schema_version: 1,
    network_namespace: args.namespace,
    sequence: args.sequence,
    issued_at: stamp(issued),
    expires_at: stamp(expires),
    keys: [{
      key_id: keyId,
      public_key_spki: publicDer.toString('base64'),
      not_before: stamp(issued),
      expires_at: stamp(expires)
    }]
  };
  const signingInput = Buffer.from(
    `mycelium.bootstrap-release-key-manifest.v1\n${canonicalJson(payload)}`,
    'utf8'
  );
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), 'mycelium-bootstrap-manifest-'));
  try {
    const payloadPath = path.join(temporaryDirectory, 'payload.bin');
    const signaturePath = path.join(temporaryDirectory, 'signature.der');
    writeFileSync(payloadPath, signingInput, { mode: 0o600 });
    const result = spawnSync('openssl', [
      'dgst', '-sha256', '-sign', args.rootPrivateKeyPath,
      '-out', signaturePath, payloadPath
    ], { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('OpenSSL failed to sign the release-key manifest');
    const signatureDer = readFileSync(signaturePath);
    const signature = derEcdsaToP1363(signatureDer).toString('base64');
    const manifest = { ...payload, signature };
    writeFileSync(args.outputPath, JSON.stringify(manifest) + '\n', { flag: 'wx', mode: 0o644 });
    process.stdout.write(`Created root-signed release-key manifest: ${args.outputPath}\n`);
    process.stdout.write(`Release key ID: ${keyId}\n`);
    process.stdout.write(`Manifest sequence: ${args.sequence}\n`);
    process.stdout.write(`Expires: ${payload.expires_at}\n`);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
