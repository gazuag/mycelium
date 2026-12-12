import { defineConfig, devices } from '@playwright/test';

const testPort = process.env.MYCELIUM_TEST_PORT ?? '8080';
const baseURL = process.env.MYCELIUM_BASE_URL ?? `http://127.0.0.1:${testPort}`;

export default defineConfig({
  testDir: './src/integration',
  timeout: 240_000,
  expect: {
    timeout: 30_000
  },
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: {
    ...devices['Desktop Chrome'],
    baseURL
  },
  ...(process.env.MYCELIUM_BASE_URL ? {} : {
    webServer: {
      command: `npm run dev -- --host 127.0.0.1 --port ${testPort} --strictPort`,
      url: baseURL,
      env: {
        ...process.env,
        VITE_E2E_TEST_API: 'true',
        VITE_EXTRA_SIGNAL_ORIGIN: '',
        VITE_LIBP2P_RUNTIME_ENABLED: 'true',
        VITE_LIBP2P_NETWORK_NAMESPACE: 'mycelium:mainnet',
        VITE_LIBP2P_RELAY_MULTIADDR: '',
        VITE_LIBP2P_LOCAL_TEST_NODE: 'true',
        VITE_BOOTSTRAP_ENDPOINTS: process.env.MYCELIUM_TEST_BOOTSTRAP_ENDPOINTS ?? '',
        VITE_BOOTSTRAP_SEED_MIRRORS: '',
        VITE_BOOTSTRAP_RELEASE_KEY_MANIFEST: '',
        VITE_CSP_ENFORCE: 'false'
      },
      reuseExistingServer: false,
      timeout: 30_000
    }
  })
});
