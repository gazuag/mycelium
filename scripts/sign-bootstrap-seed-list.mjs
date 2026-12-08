#!/usr/bin/env node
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
  process.stdout.write(`Sign a Mycelium bootstrap seed-list artifact with an authorized release key.

Usage:
  node scripts/sign-bootstrap-seed-list.mjs \\
    --namespace <network-namespace> \\
    --sequence <integer> \\
    --records-json <file-containing-a-JSON-array> \\
    --release-private-key <encrypted-pkcs8-pem-file> \\
    --output <new-seed-artifact-file>

OpenSSL prompts interactively for the encrypted release-key passphrase.
The artifact is valid for 7 days. The verifier accepts a maximum lifetime
of 30 days. The script refuses to overwrite the output file.
`);
}

function parseArgs(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (name === '--help' || name === '-h') return { help: true };
    if (!['--namespace', '--sequence', '--records-json', '--release-private-key', '--output'].includes(name)) {
      throw new Error(`Unknown argument: ${name}`);
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${name}`);
    if (values.has(name)) throw new Error(`Duplicate argument: ${name}`);
    values.set(name, value);
    index += 1;
  }
  for (const required of ['--namespace', '--sequence', '--records-json', '--release-private-key', '--output']) {
    if (!values.has(required)) throw new Error(`Missing required argument: ${required}`);
  }
  const sequence = Number(values.get('--sequence'));
  if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error('Sequence must be a non-negative safe integer');
  const namespace = values.get('--namespace');
  if (namespace.length < 1 || namespace.length > 256) throw new Error('Namespace must contain 1-256 characters');
  return {
    namespace,
    sequence,
    recordsPath: path.resolve(values.get('--records-json')),
    releasePrivateKeyPath: path.resolve(values.get('--release-private-key')),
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
  if (count < 1 || count > 4 || offset + 1 + count > bytes.length) throw new Error('Malformed DER signature length');
  let length = 0;
  for (let index = 0; index < count; index += 1) length = (length * 256) + bytes[offset + 1 + index];
  return { length, next: offset + 1 + count };
}

function derInteger(bytes, offset) {
  if (bytes[offset] !== 0x02) throw new Error('Malformed DER ECDSA integer');
  const parsed = derLength(bytes, offset + 1);
  const end = parsed.next + parsed.length;
  if (end > bytes.length) throw new Error('Truncated DER ECDSA integer');
  let value = bytes.subarray(parsed.next, end);
  while (value.length > 0 && value[0] === 0) value = value.subarray(1);
  if (value.length > 32) throw new Error('ECDSA P-256 integer exceeds 32 bytes');
  const padded = Buffer.alloc(32);
  value.copy(padded, 32 - value.length);
  return { value: padded, next: end };
}

function derEcdsaToP1363(signature) {
  if (signature[0] !== 0x30) throw new Error('OpenSSL returned a non-DER ECDSA signature');
  const length = derLength(signature, 1);
  const end = length.next + length.length;
  if (end !== signature.length) throw new Error('Malformed DER ECDSA sequence');
  const r = derInteger(signature, length.next);
  const s = derInteger(signature, r.next);
  if (s.next !== end) throw new Error('Unexpected data in DER ECDSA signature');
  return Buffer.concat([r.value, s.value]);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }
  if (!existsSync(args.recordsPath)) throw new Error('Records JSON file does not exist');
  if (!existsSync(args.releasePrivateKeyPath)) throw new Error('Release private-key file does not exist');
  if (existsSync(args.outputPath)) throw new Error('Refusing to overwrite an existing seed artifact');

  const records = JSON.parse(readFileSync(args.recordsPath, 'utf8'));
  if (!Array.isArray(records) || records.length > 128) {
    throw new Error('Records file must contain a JSON array with at most 128 entries');
  }
  const issued = new Date(Math.floor(Date.now() / 1000) * 1000);
  const expires = new Date(issued.getTime() + 7 * 24 * 60 * 60 * 1000);
  const stamp = (date) => date.toISOString().slice(0, 19) + 'Z';
  const payload = {
    domain: 'mycelium.bootstrap-seed-list',
    schema_version: 1,
    network_namespace: args.namespace,
    sequence: args.sequence,
    issued_at: stamp(issued),
    expires_at: stamp(expires),
    records
  };
  const signingInput = Buffer.from(
    `mycelium.bootstrap-seed-list.v1\n${canonicalJson(payload)}`,
    'utf8'
  );
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), 'mycelium-bootstrap-seed-'));
  try {
    const payloadPath = path.join(temporaryDirectory, 'payload.bin');
    const signaturePath = path.join(temporaryDirectory, 'signature.der');
    writeFileSync(payloadPath, signingInput, { mode: 0o600 });
    const result = spawnSync('openssl', [
      'dgst', '-sha256', '-sign', args.releasePrivateKeyPath,
      '-out', signaturePath, payloadPath
    ], { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('OpenSSL failed to sign the bootstrap seed list');
    const signature = derEcdsaToP1363(readFileSync(signaturePath)).toString('base64');
    writeFileSync(args.outputPath, JSON.stringify({ ...payload, signature }) + '\n', {
      flag: 'wx',
      mode: 0o644
    });
    process.stdout.write(`Created signed seed artifact: ${args.outputPath}\n`);
    process.stdout.write(`Sequence: ${args.sequence}\n`);
    process.stdout.write(`Records: ${records.length}\n`);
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
