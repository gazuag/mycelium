import { expect, test } from '@playwright/test';

test('browser libp2p node starts and stops with a persistent transport identity and no relay', async ({ page }) => {
  await page.goto('/src/p2p/browser-libp2p-transport.ts');
  const result = await page.evaluate(async () => {
    const transportUrl = new URL('/src/p2p/browser-libp2p-transport.ts', location.origin).href;
    const identityUrl = new URL('/src/crypto/identity.ts', location.origin).href;
    const { BrowserLibp2pTransport } = await import(/* @vite-ignore */ transportUrl);
    const { exportPrivateKey, exportPublicKey, generateIdentityKeyPair } = await import(/* @vite-ignore */ identityUrl);
    const keys = await generateIdentityKeyPair();
    const identity = {
      publicKey: await exportPublicKey(keys.publicKey),
      privateKey: await exportPrivateKey(keys.privateKey)
    };
    const transport = new BrowserLibp2pTransport(identity);
    const started = await transport.start({ readyState: 1 } as WebSocket);
    await transport.stop();
    return { peerId: started.peerId, published: started.published, stopped: transport.localPeerId === null };
  });
  expect(result.peerId).toMatch(/^12D3Koo/);
  expect(result.published).toBe(false);
  expect(result.stopped).toBe(true);
});
