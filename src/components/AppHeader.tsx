import type { ConnectionState, Contact } from '../types';
import { BrandLogo } from './BrandLogo';
import { CompactUsername } from './CompactUsername';
import { resolvePeerDisplayName } from '../utils/fingerprintNames';

interface AppHeaderProps {
  collapsed: boolean;
  onToggleCollapse: () => void;
  connectionStatus: ConnectionState;
  signallingStatus: string;
  connectedPeers: number;
  relayConnected?: boolean;
  connectedPeerIds: string[];
  contacts: Contact[];
  syncStatus: string;
  myFingerprint?: string;
  onPeerProfileClick: (peerId: string) => void;
  onHomeClick: () => void;
  onHelpClick: () => void;
}

export function AppHeader({
  collapsed,
  onToggleCollapse,
  connectionStatus,
  signallingStatus,
  connectedPeers,
  relayConnected = false,
  connectedPeerIds,
  contacts,
  syncStatus,
  myFingerprint,
  onPeerProfileClick,
  onHomeClick,
  onHelpClick
}: AppHeaderProps) {
  const isGood = signallingStatus === 'connected';
  const hasUsablePeerConnections = connectedPeers > 0;
  const isConnecting = signallingStatus === 'connecting'
    || signallingStatus === 'reconnecting'
    || connectionStatus === 'signalling'
    || connectionStatus === 'connecting';
  const isLimited = !isGood && (hasUsablePeerConnections || relayConnected);
  const isWarning = isConnecting || isLimited;
  const tone = isGood ? 'good' : isWarning ? 'warn' : 'bad';
  const summary = isGood
    ? `Connected to signalling server and ${connectedPeers} peers`
    : isLimited
      ? hasUsablePeerConnections
        ? `${connectedPeers} peer data channel${connectedPeers === 1 ? '' : 's'} open; signalling and discovery are unavailable`
        : 'Relay connection is available; no peer data channels are open yet'
      : isConnecting
        ? 'Connecting to network'
        : 'Disconnected. See diagnostics';
  const statusLabel = isGood ? 'Connected' : hasUsablePeerConnections && isLimited ? 'Peer-connected' : relayConnected && isLimited ? 'Relay-connected' : isConnecting ? 'Connecting' : 'Disconnected';
  const contactsByPeerId = new Map(contacts.map((contact) => [contact.fingerprint, contact]));

  return (
    <header className={`app-header card ${collapsed ? 'collapsed' : ''}`}>
      <div className="app-header-top">
        <button className="brand-mark" type="button" onClick={onHomeClick} aria-label="Go to Home feed">
          <BrandLogo variant="default" className="brand-logo app-brand-logo" size={32} />
          <p className="app-title">Mycelium - Private peer-to-peer social</p>
        </button>
        <div className="app-header-actions">
          <button
            className="icon-btn help-center-trigger"
            type="button"
            onClick={onHelpClick}
            aria-label="Open Help centre"
            title="Help centre"
            data-tour-target="help"
          >
            ?
          </button>
          <button
            className={`icon-btn header-menu-toggle ${tone}`}
            onClick={onToggleCollapse}
            aria-label={collapsed ? 'Open main menu' : 'Close main menu'}
            aria-expanded={!collapsed}
          >
            <span className="status-light" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className={`app-header-body ${collapsed ? 'collapsed' : ''}`}>
        <section className={`network-status-panel ${tone}`} aria-label="Peer connection status">
          <div className="network-status-summary">
            <span className="status-light" aria-hidden="true" />
            <strong>{statusLabel}</strong>
            <span>{summary}</span>
          </div>
          <div id="connected-peer-list" className="connected-peer-list">
            <strong>Open peer connections</strong>
            {connectedPeerIds.length > 0 ? connectedPeerIds.map((peerId) => (
              <div className="connected-peer" key={peerId}>
                <CompactUsername
                  peerId={peerId}
                  displayName={resolvePeerDisplayName(
                    contactsByPeerId.get(peerId)?.identityObject?.payload.display_name,
                    contactsByPeerId.get(peerId)?.authenticatedDisplayName
                  )}
                  onProfileClick={onPeerProfileClick}
                />
                <code>{peerId}</code>
              </div>
            )) : <span className="connected-peer-empty">No open data channels</span>}
          </div>
        </section>
      </div>
    </header>
  );
}
