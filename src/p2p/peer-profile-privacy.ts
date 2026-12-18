export function isUnlistedExternalPeerSession<T extends object>(
  manager: T,
  activeManager: T | undefined,
  isExternalManager: boolean,
  isContact: boolean
): boolean {
  return manager === activeManager && isExternalManager && !isContact;
}

export function canExchangePeerProfileData<T extends object>(
  manager: T,
  activeManager: T | undefined,
  isExternalManager: boolean,
  isConnected: boolean,
  isContact: boolean
): boolean {
  return manager === activeManager
    && isConnected
    && !isUnlistedExternalPeerSession(
      manager,
      activeManager,
      isExternalManager,
      isContact
    );
}


export function canExchangePublicIdentityProfile<T extends object>(
  manager: T,
  activeManager: T | undefined,
  isConnected: boolean,
  isAuthenticated: boolean
): boolean {
  return manager === activeManager && isConnected && isAuthenticated;
}

export type PeerProfileSendMode = 'none' | 'authentication' | 'full';

export function getPeerProfileSendMode<T extends object>(
  manager: T,
  activeManager: T | undefined,
  isExternalManager: boolean,
  isConnected: boolean,
  isContact: boolean
): PeerProfileSendMode {
  if (manager !== activeManager || !isConnected) return 'none';
  return isUnlistedExternalPeerSession(manager, activeManager, isExternalManager, isContact)
    ? 'authentication'
    : 'full';
}
