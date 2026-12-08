export type TransportAddressPolicy = 'any' | 'public' | 'local';
export type TransportAddressScope = 'public' | 'private' | 'loopback' | 'link-local' | 'reserved' | 'unknown';

export interface ParsedTransportAddress {
  type: 'webrtc-direct' | 'relay-webrtc';
  hostProtocol: 'ip4' | 'ip6' | 'dns4' | 'dns6';
  host: string;
  port: number;
  peerId: string;
  relayPeerId?: string;
  scope: TransportAddressScope;
}

export class TransportAddressPolicyError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'TransportAddressPolicyError';
  }
}

function fail(code: string, message: string): never {
  throw new TransportAddressPolicyError(code, message);
}

function isPeerId(value: string): boolean {
  return /^[A-Za-z0-9]{1,128}$/.test(value);
}

function parseIPv4(value: string): number[] | undefined {
  const parts = value.split('.');
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return undefined;
    const octet = Number(part);
    if (octet > 255) return undefined;
    octets.push(octet);
  }
  return octets;
}

function parseIPv6(value: string): number[] | undefined {
  if (!value || value.includes('%')) return undefined;
  let address = value;
  if (address.includes('.')) {
    const lastColon = address.lastIndexOf(':');
    if (lastColon < 0) return undefined;
    const ipv4 = parseIPv4(address.slice(lastColon + 1));
    if (!ipv4) return undefined;
    const high = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const low = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    address = `${address.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const separator = address.indexOf('::');
  let groups: string[];
  if (separator >= 0) {
    if (address.indexOf('::', separator + 2) >= 0) return undefined;
    const leftText = address.slice(0, separator);
    const rightText = address.slice(separator + 2);
    const left = leftText ? leftText.split(':') : [];
    const right = rightText ? rightText.split(':') : [];
    if (left.some((group) => !group) || right.some((group) => !group)
      || left.length + right.length >= 8) return undefined;
    groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  } else {
    groups = address.split(':');
    if (groups.length !== 8 || groups.some((group) => !group)) return undefined;
  }
  if (groups.length !== 8 || groups.some((group) => !/^[0-9A-Fa-f]{1,4}$/.test(group))) {
    return undefined;
  }
  const bytes: number[] = [];
  for (const group of groups) {
    const word = Number.parseInt(group, 16);
    bytes.push(word >> 8, word & 0xff);
  }
  return bytes;
}

function ipv4Number(octets: number[]): number {
  return octets.reduce((value, octet) => value * 256 + octet, 0);
}

function ipv4InRange(address: number, network: string, prefix: number): boolean {
  const networkAddress = ipv4Number(parseIPv4(network)!);
  const blockSize = 2 ** (32 - prefix);
  return Math.floor(address / blockSize) === Math.floor(networkAddress / blockSize);
}

function hasIPv6Prefix(address: number[], prefix: number[], bits: number): boolean {
  const wholeBytes = Math.floor(bits / 8);
  for (let index = 0; index < wholeBytes; index += 1) {
    if (address[index] !== prefix[index]) return false;
  }
  const remainingBits = bits % 8;
  if (remainingBits === 0) return true;
  const mask = (0xff << (8 - remainingBits)) & 0xff;
  return (address[wholeBytes] & mask) === (prefix[wholeBytes] & mask);
}

function classifyIPv4(octets: number[]): TransportAddressScope {
  const [a, b] = octets;
  if (a === 127) return 'loopback';
  if (a === 169 && b === 254) return 'link-local';
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private';
  const value = ipv4Number(octets);
  const reserved: Array<[string, number]> = [
    ['0.0.0.0', 8], ['100.64.0.0', 10], ['192.0.0.0', 24],
    ['192.0.2.0', 24], ['192.88.99.0', 24], ['198.18.0.0', 15],
    ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4],
    ['240.0.0.0', 4]
  ];
  return reserved.some(([network, prefix]) => ipv4InRange(value, network, prefix))
    ? 'reserved'
    : 'public';
}

function classifyIPv6(bytes: number[]): TransportAddressScope {
  if (bytes.every((byte) => byte === 0)) return 'reserved';
  if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return 'loopback';
  if (hasIPv6Prefix(bytes, [0xfe, 0x80], 10)) return 'link-local';
  if (hasIPv6Prefix(bytes, [0xfc], 7)) return 'private';
  if (!hasIPv6Prefix(bytes, [0x20, 0x00], 3)
    || hasIPv6Prefix(bytes, [0x20, 0x01, 0x0d, 0xb8], 32)
    || hasIPv6Prefix(bytes, [0x20, 0x01, 0x00, 0x02], 48)
    || hasIPv6Prefix(bytes, [0x20, 0x01, 0x00], 23)
    || hasIPv6Prefix(bytes, [0x20, 0x02], 16)
    || hasIPv6Prefix(bytes, [0x3f, 0xff], 20)) return 'reserved';
  return 'public';
}

function isDNSName(value: string): boolean {
  if (value.length > 253 || value.endsWith('.')) return false;
  const labels = value.split('.');
  return labels.length >= 1 && labels.every((label) => label.length <= 63
    && /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label))
    && !parseIPv4(value);
}

function decodeBase58(value: string): number[] | undefined {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let number = 0n;
  for (const character of value) {
    const digit = alphabet.indexOf(character);
    if (digit < 0) return undefined;
    number = number * 58n + BigInt(digit);
  }
  const decoded: number[] = [];
  while (number > 0n) {
    decoded.unshift(Number(number & 0xffn));
    number >>= 8n;
  }
  for (const character of value) {
    if (character !== '1') break;
    decoded.unshift(0);
  }
  return decoded;
}

function decodeBase64Url(value: string): number[] | undefined {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
  const decoded: number[] = [];
  let accumulator = 0;
  let bits = 0;
  for (const character of value) {
    accumulator = (accumulator << 6) | alphabet.indexOf(character);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      decoded.push((accumulator >> bits) & 0xff);
      accumulator &= (1 << bits) - 1;
    }
  }
  if (bits > 0 && accumulator !== 0) return undefined;
  const encoded = encodeBase64Url(decoded);
  return encoded === value ? decoded : undefined;
}

function encodeBase64Url(bytes: number[]): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let result = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index];
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    result += alphabet[first >> 2];
    result += alphabet[((first & 3) << 4) | ((second ?? 0) >> 4)];
    if (second !== undefined) result += alphabet[((second & 15) << 2) | ((third ?? 0) >> 6)];
    if (third !== undefined) result += alphabet[third & 63];
  }
  return result;
}

function validCertificateHash(value: string): boolean {
  if (value.startsWith('z')) {
    const bytes = decodeBase58(value.slice(1));
    return !!bytes && bytes.length === 34 && bytes[0] === 0x12 && bytes[1] === 0x20;
  }
  if (value.startsWith('u')) {
    const bytes = decodeBase64Url(value.slice(1));
    return !!bytes && bytes.length === 34 && bytes[0] === 0x12 && bytes[1] === 0x20;
  }
  return false;
}

function parsePort(value: string): number {
  if (!/^[1-9][0-9]{0,4}$/.test(value)) return fail('INVALID_ADDRESS', 'Invalid transport port');
  const port = Number(value);
  if (port < 1 || port > 65535) return fail('INVALID_ADDRESS', 'Transport port is out of range');
  return port;
}

export function parseTransportAddress(address: string, expectedPeerId: string): ParsedTransportAddress {
  if (typeof address !== 'string' || address.length === 0 || address.length > 2048
    || !/^[\x21-\x7e]+$/.test(address) || typeof expectedPeerId !== 'string' || !isPeerId(expectedPeerId)) {
    return fail('INVALID_ADDRESS', 'Transport address must be bounded ASCII and identify a valid Peer ID');
  }
  const parts = address.split('/').slice(1);
  if (address[0] !== '/' || parts.some((part) => !part)) {
    return fail('INVALID_ADDRESS', 'Malformed multiaddr path');
  }
  const protocol = parts[0];
  const host = parts[1];
  const direct = parts.length === 9 && (protocol === 'ip4' || protocol === 'ip6')
    && parts[2] === 'udp' && parts[4] === 'webrtc-direct'
    && parts[5] === 'certhash' && parts[7] === 'p2p';
  const relay = parts.length === 12
    && ['ip4', 'ip6', 'dns4', 'dns6'].includes(protocol)
    && parts[2] === 'tcp' && parts[4] === 'tls' && parts[5] === 'ws'
    && parts[6] === 'p2p' && parts[8] === 'p2p-circuit'
    && parts[9] === 'webrtc' && parts[10] === 'p2p';
  if (!direct && !relay) return fail('INVALID_ADDRESS', 'Unsupported transport multiaddr form');

  if (direct && parts[8] !== expectedPeerId) {
    return fail('PEER_ID_MISMATCH', 'Address must end in the binding Peer ID');
  }
  if (relay && parts[11] !== expectedPeerId) {
    return fail('PEER_ID_MISMATCH', 'Address must end in the binding Peer ID');
  }
  let scope: TransportAddressScope;
  if (protocol === 'ip4') {
    const parsed = parseIPv4(host);
    if (!parsed) return fail('INVALID_ADDRESS', 'Invalid IPv4 transport host');
    scope = classifyIPv4(parsed);
  } else if (protocol === 'ip6') {
    const parsed = parseIPv6(host);
    if (!parsed) return fail('INVALID_ADDRESS', 'Invalid IPv6 transport host');
    scope = classifyIPv6(parsed);
  } else {
    if (!isDNSName(host)) return fail('INVALID_ADDRESS', 'Invalid DNS transport host');
    scope = 'unknown';
  }

  const port = parsePort(parts[3]);
  if (direct && !validCertificateHash(parts[6])) {
    return fail('INVALID_ADDRESS', 'Invalid SHA-256 certhash');
  }
  let relayPeerId: string | undefined;
  if (relay) {
    relayPeerId = parts[7];
    if (!isPeerId(relayPeerId)) return fail('INVALID_ADDRESS', 'Invalid relay Peer ID');
  }
  return {
    type: direct ? 'webrtc-direct' : 'relay-webrtc',
    hostProtocol: protocol as ParsedTransportAddress['hostProtocol'],
    host,
    port,
    peerId: expectedPeerId,
    ...(relayPeerId ? { relayPeerId } : {}),
    scope
  };
}

export function validateTransportAddress(
  address: string,
  expectedPeerId: string,
  policy: TransportAddressPolicy = 'any'
): ParsedTransportAddress {
  if (!['any', 'public', 'local'].includes(policy)) {
    return fail('INVALID_POLICY', 'Unknown transport-address policy');
  }
  const parsed = parseTransportAddress(address, expectedPeerId);
  if (policy === 'public' && parsed.scope !== 'public') {
    return fail('ADDRESS_POLICY', 'Public transport policy requires a globally routable IP address');
  }
  if (policy === 'local' && !['private', 'loopback', 'link-local'].includes(parsed.scope)) {
    return fail('ADDRESS_POLICY', 'Local transport policy requires a private, loopback, or link-local IP address');
  }
  return parsed;
}

export function classifyTransportAddressScope(address: string, expectedPeerId: string): TransportAddressScope {
  return parseTransportAddress(address, expectedPeerId).scope;
}
