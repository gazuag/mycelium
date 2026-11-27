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

      const signalOrigins = ['wss://discover.unfilter.ing:8443'];
      const extraSignalOrigin = env.VITE_EXTRA_SIGNAL_ORIGIN?.trim();
      if (extraSignalOrigin) signalOrigins.push(extraSignalOrigin);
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
