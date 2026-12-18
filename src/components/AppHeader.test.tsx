import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Contact } from '../types';
import { fingerprintToHumanName } from '../utils/fingerprintNames';
import { AppHeader } from './AppHeader';

const peerId = 'aa:bb:cc:dd:ee:ff:00:11';

function renderHeader(contacts: Contact[], overrides: Partial<{ signallingStatus: string; connectedPeers: number; relayConnected: boolean; connectionStatus: 'idle' | 'signalling' | 'connecting' | 'connected' | 'disconnected' }> = {}) {
  return renderToStaticMarkup(
    <AppHeader
      collapsed={false}
      onToggleCollapse={() => {}}
      connectionStatus={overrides.connectionStatus ?? "connected"}
      signallingStatus={overrides.signallingStatus ?? "connected"}
      connectedPeers={overrides.connectedPeers ?? 1}
      relayConnected={overrides.relayConnected ?? false}
      connectedPeerIds={[peerId]}
      contacts={contacts}
      syncStatus="synced"
      onPeerProfileClick={() => {}}
      onHomeClick={() => {}}
      onHelpClick={() => {}}
    />
  );
}

describe('AppHeader network status', () => {
  it('shows a limited peer-connected warning when signalling is disabled but data channels remain open', () => {
    const markup = renderHeader([], { signallingStatus: 'disabled', connectedPeers: 1 });

    expect(markup).toContain('network-status-panel warn');
    expect(markup).toContain('Peer-connected');
    expect(markup).toContain('1 peer data channel open; signalling and discovery are unavailable');
  });

  it('shows relay-connected when the configured relay is reachable but no peer data channel is open', () => {
    const markup = renderHeader([], { signallingStatus: 'disabled', connectedPeers: 0, relayConnected: true });

    expect(markup).toContain('network-status-panel warn');
    expect(markup).toContain('Relay-connected');
    expect(markup).toContain('Relay connection is available; no peer data channels are open yet');
  });

  it('shows disconnected when neither signalling nor peer connections are available', () => {
    const markup = renderHeader([], { signallingStatus: 'disabled', connectedPeers: 0 });

    expect(markup).toContain('network-status-panel bad');
    expect(markup).toContain('Disconnected');
  });
});

describe('AppHeader connected peer names', () => {
  it('uses authenticated metadata when the signed identity profile is missing', () => {
    const contact: Contact = {
      publicKey: peerId,
      fingerprint: peerId,
      authenticatedDisplayName: 'Metadata name',
      addedAt: new Date(0).toISOString(),
      followed: false
    };

    expect(renderHeader([contact])).toContain('Metadata name');
  });

  it('falls back to the generated handle when no display name is available', () => {
    const markup = renderHeader([]);
    expect(markup).toContain(`class="peer-name-primary">${fingerprintToHumanName(peerId)}</span>`);
  });

  it('places a persistent Help control before the header connection indicator', () => {
    const markup = renderHeader([]);
    expect(markup.indexOf('help-center-trigger')).toBeLessThan(markup.indexOf('header-menu-toggle'));
  });
});
