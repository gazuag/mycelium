// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsPage } from './SettingsPage';
import { DEFAULT_WEB_PUSH_NOTIFICATION_PREFERENCES } from '../services/web-push-notifications';
import { MAX_MANUAL_BINDING_BYTES } from '../services/manual-bootstrap-binding-constants';

vi.mock('qrcode', () => ({
  default: { toDataURL: vi.fn(async () => 'data:image/png;base64,qr') }
}));

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

function makeProps(overrides: Partial<ComponentProps<typeof SettingsPage>> = {}): ComponentProps<typeof SettingsPage> {
  return {
    identityId: 'identity',
    publicKey: 'public-key',
    onResetApp: vi.fn(),
    onAddPeerAddress: vi.fn(async () => true),
    logs: [],
    onClearLogs: vi.fn(),
    signalEndpoint: '',
    discoveryEndpoint: '',
    connectionStatus: 'connected',
    signallingStatus: 'connected',
    serverUseMode: 'server-assisted',
    onSaveServerUseMode: vi.fn(() => true),
    connectedPeers: 0,
    syncStatus: '',
    recommendationFrequency: 1,
    discoveryFrequency: 1,
    onSaveInjectionFrequencies: vi.fn(),
    publishToDiscovery: false,
    onSavePublishToDiscovery: vi.fn(() => true),
    objectStorageLimitMb: 500,
    objectStorageUsedBytes: 0,
    onSaveObjectStorageLimit: vi.fn(() => true),
    externalImageLimitMb: 5,
    onSaveExternalImageLimit: vi.fn(() => true),
    webPushNotificationPreferences: DEFAULT_WEB_PUSH_NOTIFICATION_PREFERENCES,
    onSaveWebPushNotificationPreference: vi.fn(() => true),
    onWebPushChanged: vi.fn(async () => {}),
    onExportIdentity: vi.fn(async () => {}),
    onExportLocalObservations: vi.fn(async () => {}),
    onImportIdentity: vi.fn(async () => {}),
    onImportManualBinding: vi.fn(async () => 'Imported locally.'),
    onExportManualBinding: vi.fn(async () => '{"binding":{},"signature":"signed"}'),
    onCreateIdentity: vi.fn(),
    onClearIdentity: vi.fn(),
    ...overrides
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SettingsPage manual bootstrap binding controls', () => {
  it('rejects oversized files before reading or importing their contents', async () => {
    const onImportManualBinding = vi.fn(async () => 'Imported locally.');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(<SettingsPage {...makeProps({ onImportManualBinding })} />));

    const fileInput = container.querySelector<HTMLInputElement>('input[aria-label="Import signed binding JSON file"]');
    const file = new File(['x'.repeat(MAX_MANUAL_BINDING_BYTES + 1)], 'too-large.json', {
      type: 'application/json'
    });
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [file] });
    await act(async () => fileInput?.dispatchEvent(new Event('change', { bubbles: true })));

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('no larger than 16 KiB');
    expect(onImportManualBinding).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    container.remove();
  });

  it('renders the exported QR and copy-JSON action, and reports unavailable export errors', async () => {
    const previousCreateObjectURL = URL.createObjectURL;
    const previousRevokeObjectURL = URL.revokeObjectURL;
    const createObjectURL = vi.fn(() => 'blob:signed-binding');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL });
    const previousClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(<SettingsPage {...makeProps()} />));
    const exportButton = [...container.querySelectorAll('button')]
      .find((button) => button.textContent === 'Export my signed binding')!;
    await act(async () => exportButton.click());

    expect(container.querySelector('img[alt="QR code for the exported signed transport binding"]')).not.toBeNull();
    const copyButton = [...container.querySelectorAll('button')]
      .find((button) => button.textContent === 'Copy JSON')!;
    await act(async () => copyButton.click());
    expect(writeText).toHaveBeenCalledWith('{"binding":{},"signature":"signed"}');
    expect([...container.querySelectorAll('[role="status"]')]
      .some((status) => status.textContent === 'Signed binding JSON copied.')).toBe(true);
    expect(createObjectURL).toHaveBeenCalledOnce();
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 1)));

    await act(async () => root.unmount());
    container.remove();
    if (previousCreateObjectURL) {
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: previousCreateObjectURL });
    } else {
      delete (URL as Partial<typeof URL>).createObjectURL;
    }
    if (previousRevokeObjectURL) {
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: previousRevokeObjectURL });
    } else {
      delete (URL as Partial<typeof URL>).revokeObjectURL;
    }
    if (previousClipboard) Object.defineProperty(navigator, 'clipboard', previousClipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');

    const oversizedContainer = document.createElement('div');
    document.body.appendChild(oversizedContainer);
    const oversizedRoot = createRoot(oversizedContainer);
    await act(async () => oversizedRoot.render(
      <SettingsPage {...makeProps({
        onExportManualBinding: async () => 'x'.repeat(MAX_MANUAL_BINDING_BYTES + 1)
      })} />
    ));
    await act(async () => [...oversizedContainer.querySelectorAll('button')]
      .find((button) => button.textContent === 'Export my signed binding')!.click());
    expect(oversizedContainer.querySelector('[role="alert"]')?.textContent)
      .toContain('exceeds the 16 KiB export limit');
    expect(oversizedContainer.querySelector('img[alt="QR code for the exported signed transport binding"]'))
      .toBeNull();
    await act(async () => oversizedRoot.unmount());
    oversizedContainer.remove();

    const unavailableContainer = document.createElement('div');
    document.body.appendChild(unavailableContainer);
    const unavailableRoot = createRoot(unavailableContainer);
    await act(async () => unavailableRoot.render(
      <SettingsPage {...makeProps({
        onExportManualBinding: async () => { throw new Error('No active published signed transport binding is available.'); }
      })} />
    ));
    await act(async () => [...unavailableContainer.querySelectorAll('button')]
      .find((button) => button.textContent === 'Export my signed binding')!.click());
    expect(unavailableContainer.querySelector('[role="alert"]')?.textContent)
      .toContain('No active published signed transport binding is available.');
    await act(async () => unavailableRoot.unmount());
    unavailableContainer.remove();
  });
});
