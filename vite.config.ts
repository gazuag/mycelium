import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { buildSecurityHeaders } from './scripts/security-headers';
import { usernameVocabularyPlugin } from './scripts/username-vocabulary';
import { parseSecureRelayAddress } from './src/p2p/libp2p-relay-address';

function cloudflareSecurityHeaders(): Plugin {
  let headers: string;

  return {
    name: 'cloudflare-security-headers',
    apply: 'build',
    configResolved(config) {
      const env = { ...loadEnv(config.mode, config.envDir, ''), ...process.env };
      const meteredDomain = env.VITE_METERED_APP_DOMAIN;
      if (!meteredDomain?.trim()) {
        throw new Error('Cloudflare security headers: VITE_METERED_APP_DOMAIN is required.');
      }

      const signalServerUrl = env.VITE_SIGNAL_SERVER_URL?.trim() || 'wss://discover.unfilter.ing:8443';
      let parsedSignalUrl: URL;
      try {
        parsedSignalUrl = new URL(signalServerUrl);
      } catch {
        throw new Error('Cloudflare security headers: VITE_SIGNAL_SERVER_URL must be a valid WebSocket URL.');
      }
      const signalHostname = parsedSignalUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      const isLoopbackSignal = ['localhost', '127.0.0.1', '::1'].includes(signalHostname);
      if (parsedSignalUrl.protocol !== 'wss:' && !(parsedSignalUrl.protocol === 'ws:' && isLoopbackSignal)) {
        throw new Error('Cloudflare security headers: VITE_SIGNAL_SERVER_URL must use wss:// outside loopback.');
      }

      const signalOrigins = [parsedSignalUrl.origin];
      const extraSignalOrigin = env.VITE_EXTRA_SIGNAL_ORIGIN?.trim();
      if (extraSignalOrigin) {
        let parsedExtraSignalOrigin: URL;
        try {
          parsedExtraSignalOrigin = new URL(extraSignalOrigin);
        } catch {
          throw new Error('Cloudflare security headers: VITE_EXTRA_SIGNAL_ORIGIN must be a valid WebSocket origin.');
        }
        const extraHostname = parsedExtraSignalOrigin.hostname.replace(/^\[|\]$/g, '').toLowerCase();
        const isLoopbackExtra = ['localhost', '127.0.0.1', '::1'].includes(extraHostname);
        if (parsedExtraSignalOrigin.protocol !== 'wss:' && !(parsedExtraSignalOrigin.protocol === 'ws:' && isLoopbackExtra)) {
          throw new Error('Cloudflare security headers: VITE_EXTRA_SIGNAL_ORIGIN must use wss:// outside loopback.');
        }
        signalOrigins.push(parsedExtraSignalOrigin.origin);
      }
      const relayMultiaddr = env.VITE_LIBP2P_RELAY_MULTIADDR?.trim();
      if (relayMultiaddr) signalOrigins.push(parseSecureRelayAddress(relayMultiaddr).origin);
      const webPushSenderUrl = env.VITE_WEB_PUSH_SENDER_URL?.trim();

      headers = buildSecurityHeaders({
        signalOrigins,
        meteredDomain,
        enforce: env.VITE_CSP_ENFORCE === 'true',
        webPushSenderUrl
      });
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: '_headers', source: headers });
    }
  };
}

export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, process.cwd(), ''), ...process.env };
  return {
    define: {
      'globalThis.VITE_SIGNAL_SERVER_URL': JSON.stringify(env.VITE_SIGNAL_SERVER_URL ?? '')
    },
    plugins: [react(), usernameVocabularyPlugin(), cloudflareSecurityHeaders()],
    optimizeDeps: {
      include: ['qrcode']
    },
    server: {
      host: 'localhost',
      port: 8080,
      strictPort: true
    }
  };
});
