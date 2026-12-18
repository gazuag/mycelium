import { describe, expect, it } from 'vitest';
import {
  canExchangePeerProfileData,
  canExchangePublicIdentityProfile,
  getPeerProfileSendMode,
  isUnlistedExternalPeerSession
} from './peer-profile-privacy';

describe('peer profile privacy policy', () => {
  it('restricts an active external session that is not already a contact', () => {
    const manager = {};

    expect(isUnlistedExternalPeerSession(manager, manager, true, false)).toBe(true);
    expect(canExchangePeerProfileData(manager, manager, true, true, false)).toBe(false);
    expect(canExchangePeerProfileData(manager, manager, true, true, true)).toBe(true);
  });

  it('does not classify a stale external manager by fingerprint alone', () => {
    const staleManager = {};
    const activeManager = {};

    expect(isUnlistedExternalPeerSession(staleManager, activeManager, true, false)).toBe(false);
    expect(canExchangePeerProfileData(staleManager, activeManager, true, true, false)).toBe(false);
    expect(canExchangePeerProfileData(activeManager, activeManager, false, true, false)).toBe(true);
  });

  it('allows only an authenticated active session to exchange its public signed identity profile', () => {
    const manager = {};
    const replacedManager = {};

    expect(canExchangePublicIdentityProfile(manager, manager, true, true)).toBe(true);
    expect(canExchangePublicIdentityProfile(manager, manager, true, false)).toBe(false);
    expect(canExchangePublicIdentityProfile(manager, manager, false, true)).toBe(false);
    expect(canExchangePublicIdentityProfile(replacedManager, manager, true, true)).toBe(false);
  });

  it('selects minimal authentication only for connected active unlisted external sessions', () => {
    const manager = {};
    const replacedManager = {};

    expect(getPeerProfileSendMode(manager, manager, true, true, false)).toBe('authentication');
    expect(getPeerProfileSendMode(manager, manager, true, true, true)).toBe('full');
    expect(getPeerProfileSendMode(manager, manager, false, true, false)).toBe('full');
    expect(getPeerProfileSendMode(manager, manager, true, false, false)).toBe('none');
    expect(getPeerProfileSendMode(replacedManager, manager, true, true, false)).toBe('none');
  });
});
