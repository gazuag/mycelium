import { useCallback, useEffect, useRef, useState } from 'react';
import packageJson from '../../package.json';
import type { LogCategory, LogEntry } from '../App';
import {
  BYTES_PER_MB,
  DEFAULT_OBJECT_STORAGE_BYTES,
  MAX_OBJECT_STORAGE_LIMIT_MB,
  MIN_OBJECT_STORAGE_BYTES
} from '../object-layer/storage-gc';
import { DEFAULT_EXTERNAL_IMAGE_LIMIT_MB, MAX_EXTERNAL_IMAGE_LIMIT_MB } from '../markdown/external-content';
import { webPushManager, type WebPushStatus } from '../services/web-push';
import type { WebPushNotificationCategory, WebPushNotificationPreferences } from '../services/web-push-notifications';
import type { ServerUseMode } from '../p2p/server-use-mode';
import { MAX_MANUAL_BINDING_BYTES } from '../services/manual-bootstrap-binding-constants';

interface SettingsPageProps {
  identityId: string;
  publicKey: string;
  onResetApp: () => void;
  onAddPeerAddress: (address: string) => Promise<boolean>;
  logs: LogEntry[];
  onClearLogs: () => void;
  signalEndpoint: string;
  discoveryEndpoint: string;
  connectionStatus: string;
  signallingStatus: string;
  serverUseMode: ServerUseMode;
  onSaveServerUseMode: (mode: ServerUseMode) => boolean;
  connectedPeers: number;
  syncStatus: string;
  recommendationFrequency: number;
  discoveryFrequency: number;
  onSaveInjectionFrequencies: (recommendationFrequency: number, discoveryFrequency: number) => void;
  publishToDiscovery: boolean;
  onSavePublishToDiscovery: (enabled: boolean) => boolean;
  objectStorageLimitMb: number;
  objectStorageUsedBytes: number | null;
  onSaveObjectStorageLimit: (limitMb: number) => boolean;
  externalImageLimitMb: number;
  onSaveExternalImageLimit: (limitMb: number) => boolean;
  webPushNotificationPreferences: WebPushNotificationPreferences;
  onSaveWebPushNotificationPreference: (category: WebPushNotificationCategory, enabled: boolean) => boolean;
  onWebPushChanged: () => Promise<void>;
  onExportIdentity: (passphrase: string) => Promise<void>;
  onExportLocalObservations: () => Promise<void>;
  onImportIdentity: (file: File, passphrase: string) => Promise<void>;
  onImportManualBinding: (json: string) => Promise<string>;
  onExportManualBinding: () => Promise<string>;
  onCreateIdentity: () => void;
  onClearIdentity: () => void;
}

function parseFrequencyDraft(value: string): number | undefined {
  if (!/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export function SettingsPage({
  identityId,
  publicKey,
  onResetApp,
  onAddPeerAddress,
  logs,
  onClearLogs,
  signalEndpoint,
  discoveryEndpoint,
  connectionStatus,
  signallingStatus,
  serverUseMode,
  onSaveServerUseMode,
  connectedPeers,
  syncStatus,
  recommendationFrequency,
  discoveryFrequency,
  onSaveInjectionFrequencies,
  publishToDiscovery,
  onSavePublishToDiscovery,
  objectStorageLimitMb,
  objectStorageUsedBytes,
  onSaveObjectStorageLimit,
  externalImageLimitMb,
  onSaveExternalImageLimit,
  webPushNotificationPreferences,
  onSaveWebPushNotificationPreference,
  onWebPushChanged,
  onExportIdentity,
  onExportLocalObservations,
  onImportIdentity,
  onImportManualBinding,
  onExportManualBinding,
  onCreateIdentity,
  onClearIdentity
}: SettingsPageProps) {
  const [newPeerAddress, setNewPeerAddress] = useState('');
  const [exportPassphrase, setExportPassphrase] = useState('');
  const [exportPassphraseConfirmation, setExportPassphraseConfirmation] = useState('');
  const [importPassphrase, setImportPassphrase] = useState('');
  const [identityBackupError, setIdentityBackupError] = useState('');
  const [identityBackupStatus, setIdentityBackupStatus] = useState('');
  const [observationExportError, setObservationExportError] = useState('');
  const [observationExportStatus, setObservationExportStatus] = useState('');
  const identityImportInput = useRef<HTMLInputElement>(null);
  const manualBindingImportInput = useRef<HTMLInputElement>(null);
  const [manualBindingDraft, setManualBindingDraft] = useState('');
  const [manualBindingError, setManualBindingError] = useState('');
  const [manualBindingStatus, setManualBindingStatus] = useState('');
  const [manualBindingBusy, setManualBindingBusy] = useState(false);
  const [exportedBindingJson, setExportedBindingJson] = useState('');
  const [exportedBindingQr, setExportedBindingQr] = useState('');
  const [recommendationFrequencyDraft, setRecommendationFrequencyDraft] = useState(String(recommendationFrequency));
  const [discoveryFrequencyDraft, setDiscoveryFrequencyDraft] = useState(String(discoveryFrequency));
  const [frequencyError, setFrequencyError] = useState('');
  const [frequencySaveStatus, setFrequencySaveStatus] = useState('');
  const [publishSettingError, setPublishSettingError] = useState('');
  const [serverUseModeError, setServerUseModeError] = useState('');
  const [objectStorageLimitDraft, setObjectStorageLimitDraft] = useState(String(objectStorageLimitMb));
  const [objectStorageLimitError, setObjectStorageLimitError] = useState('');
  const [objectStorageLimitSaveStatus, setObjectStorageLimitSaveStatus] = useState('');
  const [externalImageLimitDraft, setExternalImageLimitDraft] = useState(String(externalImageLimitMb));
  const [externalImageLimitError, setExternalImageLimitError] = useState('');
  const [externalImageLimitSaveStatus, setExternalImageLimitSaveStatus] = useState('');
  const [webPushStatus, setWebPushStatus] = useState<WebPushStatus | null>(null);
  const [webPushBusy, setWebPushBusy] = useState(false);
  const [webPushError, setWebPushError] = useState('');
  const [notificationPreferenceError, setNotificationPreferenceError] = useState('');
  const [followConfirmation, setFollowConfirmation] = useState('');
  const followConfirmationTimer = useRef<number | undefined>(undefined);
  const [identityCopyStatus, setIdentityCopyStatus] = useState('');
  const [logFilters, setLogFilters] = useState<Record<LogCategory, boolean>>({
    pingPong: true,
    discovery: true,
    postRequests: true,
    objectStorage: true,
    ice: true,
    general: true
  });
  const isGood = signallingStatus === 'connected';
  const isWarning = signallingStatus === 'connecting' || signallingStatus === 'reconnecting' || connectionStatus === 'signalling' || connectionStatus === 'connecting';
  const tone = isGood ? 'good' : isWarning ? 'warn' : 'bad';
  const summary = isGood
    ? `Connected to signalling server and ${connectedPeers} peers`
    : isWarning
      ? 'Connecting to network'
      : 'Disconnected. See diagnostics';

  const refreshWebPushStatus = useCallback(async () => {
    try {
      setWebPushStatus(await webPushManager.getStatus());
      setWebPushError('');
    } catch (error) {
      setWebPushError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  useEffect(() => {
    setRecommendationFrequencyDraft(String(recommendationFrequency));
    setDiscoveryFrequencyDraft(String(discoveryFrequency));
  }, [recommendationFrequency, discoveryFrequency]);

  useEffect(() => {
    void refreshWebPushStatus();
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') void refreshWebPushStatus();
    };
    window.addEventListener('focus', refreshWhenVisible);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    return () => {
      window.removeEventListener('focus', refreshWhenVisible);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, [refreshWebPushStatus]);

  useEffect(() => {
    setObjectStorageLimitDraft(String(objectStorageLimitMb));
  }, [objectStorageLimitMb]);

  useEffect(() => {
    setExternalImageLimitDraft(String(externalImageLimitMb));
  }, [externalImageLimitMb]);

  useEffect(() => () => {
    if (followConfirmationTimer.current !== undefined) {
      window.clearTimeout(followConfirmationTimer.current);
    }
  }, []);

  const handleCopyFingerprint = async () => {
    try {
      try {
        await navigator.clipboard.writeText(identityId);
      } catch {
        const textarea = document.createElement('textarea');
        textarea.value = identityId;
        textarea.setAttribute('readonly', 'true');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        const copied = document.execCommand('copy');
        textarea.remove();
        if (!copied) throw new Error('Clipboard copy was rejected.');
      }
      setIdentityCopyStatus('Fingerprint copied.');
    } catch {
      setIdentityCopyStatus('Could not copy fingerprint. Select and copy it manually.');
    }
  };

  const handleCopyDiagnostics = async () => {
    const text = logs.filter((entry) => logFilters[entry.category]).map((entry) => entry.text).join('\n');
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // fallback to a hidden textarea for browsers that block clipboard access
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', 'true');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      textarea.remove();
    }
  };

  const enableWebPush = async () => {
    setWebPushBusy(true);
    setWebPushError('');
    try {
      setWebPushStatus(await webPushManager.enable());
      await onWebPushChanged();
    } catch (error) {
      setWebPushError(error instanceof Error ? error.message : String(error));
      await refreshWebPushStatus();
    } finally {
      setWebPushBusy(false);
    }
  };

  const disableWebPush = async () => {
    setWebPushBusy(true);
    setWebPushError('');
    try {
      await webPushManager.disable();
      await refreshWebPushStatus();
    } catch (error) {
      setWebPushError(error instanceof Error ? error.message : String(error));
      await refreshWebPushStatus();
    } finally {
      await onWebPushChanged();
      setWebPushBusy(false);
    }
  };

  const importManualBinding = async (json: string) => {
    setManualBindingError('');
    setManualBindingStatus('');
    if (new TextEncoder().encode(json).byteLength > MAX_MANUAL_BINDING_BYTES) {
      setManualBindingError('Signed binding JSON must be no larger than 16 KiB.');
      return;
    }
    setManualBindingBusy(true);
    try {
      setManualBindingStatus(await onImportManualBinding(json));
    } catch (error) {
      setManualBindingError(error instanceof Error ? error.message : String(error));
    } finally {
      setManualBindingBusy(false);
    }
  };

  const exportManualBinding = async () => {
    setManualBindingError('');
    setManualBindingStatus('');
    setExportedBindingJson('');
    setExportedBindingQr('');
    try {
      const json = await onExportManualBinding();
      if (new TextEncoder().encode(json).byteLength > MAX_MANUAL_BINDING_BYTES) {
        throw new Error('The signed binding exceeds the 16 KiB export limit.');
      }
      const { default: QRCode } = await import('qrcode');
      const qr = await QRCode.toDataURL(json, {
        errorCorrectionLevel: 'M',
        margin: 1,
        width: 240
      });
      const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'mycelium-signed-transport-binding.json';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
      setExportedBindingJson(json);
      setExportedBindingQr(qr);
      setManualBindingStatus('Signed binding downloaded.');
    } catch (error) {
      setManualBindingError(error instanceof Error ? error.message : String(error));
    }
  };

  const copyExportedBinding = async () => {
    try {
      try {
        await navigator.clipboard.writeText(exportedBindingJson);
      } catch {
        const textarea = document.createElement('textarea');
        textarea.value = exportedBindingJson;
        textarea.setAttribute('readonly', 'true');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        const copied = document.execCommand('copy');
        textarea.remove();
        if (!copied) throw new Error('Clipboard copy was rejected.');
      }
      setManualBindingStatus('Signed binding JSON copied.');
    } catch {
      setManualBindingError('Could not copy signed binding JSON. Select and copy it manually.');
    }
  };

  const webPushStatusText = (() => {
    switch (webPushStatus?.state) {
      case 'unsupported': return 'Web Push is unavailable in this browser or context.';
      case 'configuration-missing': return 'Web Push is not configured for this deployment yet.';
      case 'disabled': return 'Web Push is disabled.';
      case 'permission-not-granted': return 'Notification permission has not been granted.';
      case 'permission-denied': return 'Notifications are blocked in browser settings. Change that permission there before enabling Web Push.';
      case 'enabled': return 'Web Push is enabled and this browser has a subscription.';
      case 'subscription-unavailable': return 'Web Push is enabled, but the browser subscription is unavailable. Retry to create a new subscription or disable Web Push.';
      default: return 'Checking Web Push availability…';
    }
  })();

  return (
    <section className="page-view">
      <div className="page-header">
        <h2>Settings</h2>
        <p className="note">Configure your Home feed and peer connections.</p>
      </div>

      <div className="card">
        <section>
          <h3>Settings</h3>
        </section>

        <section aria-labelledby="connection-mode-heading">
          <h3 id="connection-mode-heading">Connection mode</h3>
          <label className="checkbox-row">
            <input
              type="radio"
              name="server-use-mode"
              value="server-assisted"
              checked={serverUseMode === 'server-assisted'}
              onChange={() => setServerUseModeError(
                onSaveServerUseMode('server-assisted')
                  ? ''
                  : 'Connection mode could not be saved.'
              )}
            />
            <span>Server-assisted (default)</span>
          </label>
          <label className="checkbox-row">
            <input
              type="radio"
              name="server-use-mode"
              value="peer-only"
              checked={serverUseMode === 'peer-only'}
              onChange={() => setServerUseModeError(
                onSaveServerUseMode('peer-only')
                  ? ''
                  : 'Connection mode could not be saved.'
              )}
            />
            <span>Peer-only (testing)</span>
          </label>
          {serverUseModeError ? <p className="note" role="alert">{serverUseModeError}</p> : null}
          <p className="note">
            {serverUseMode === 'peer-only'
              ? 'The signalling and discovery server is disabled. Existing direct peer connections remain available, but new connections and reconnections that need server signalling will not work.'
              : 'The signalling server provides peer presence, connection setup, and discovery.'}
          </p>
          <p className="note">
            Switching to peer-only closes the signalling socket and cancels pending negotiations. Established direct data channels are kept open. Switching back reconnects to the server; retry any cancelled connection attempt.
          </p>
        </section>

        <section aria-labelledby="post-publishing-settings-heading">
          <h3 id="post-publishing-settings-heading">Post publishing</h3>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={publishToDiscovery}
              onChange={(event) => {
                const saved = onSavePublishToDiscovery(event.currentTarget.checked);
                setPublishSettingError(saved ? '' : 'Publish to discovery setting could not be saved.');
              }}
            />
            <span>Publish to discovery</span>
          </label>
          {publishSettingError ? <p className="note" role="alert">{publishSettingError}</p> : null}
          <p className="note">When enabled, your posts and replies are shared with discovery.</p>
        </section>

        <section aria-labelledby="web-push-settings-heading">
          <h3 id="web-push-settings-heading">Web Push</h3>
          <div className="add-peer-card">
            <p className="note" role="status" aria-live="polite">{webPushStatusText}</p>
            {webPushStatus?.subscribed && webPushStatus.state !== 'enabled'
              ? <p className="note">A browser subscription already exists, but Mycelium has not enabled Web Push.</p>
              : null}
            {webPushStatus?.state === 'permission-denied'
              ? <p className="note">Mycelium will not ask again automatically.</p>
              : null}
            {webPushError ? <p className="note" role="alert">{webPushError}</p> : null}
            <div className="row">
              {webPushStatus?.state === 'enabled' ? (
                <button className="btn secondary" type="button" disabled={webPushBusy} onClick={() => void disableWebPush()}>
                  Disable Web Push
                </button>
              ) : (
                <button
                  className="btn"
                  type="button"
                  disabled={webPushBusy || !webPushStatus || ['unsupported', 'configuration-missing', 'permission-denied'].includes(webPushStatus.state)}
                  onClick={() => void enableWebPush()}
                >
                  {webPushStatus?.state === 'subscription-unavailable' ? 'Retry Web Push subscription' : 'Enable Web Push'}
                </button>
              )}
            </div>
            <p className="note">Enabling requests notification permission only after you choose this action. Mycelium shares your subscription capability with peers you exchange authenticated profile information with, so they can send notifications to this browser.</p>
          </div>
          <h4>Notification preferences</h4>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={webPushNotificationPreferences.directMessages}
              onChange={(event) => setNotificationPreferenceError(
                onSaveWebPushNotificationPreference('directMessages', event.currentTarget.checked)
                  ? ''
                  : 'Notification preference could not be saved.'
              )}
            />
            <span>Direct messages</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={webPushNotificationPreferences.replies}
              onChange={(event) => setNotificationPreferenceError(
                onSaveWebPushNotificationPreference('replies', event.currentTarget.checked)
                  ? ''
                  : 'Notification preference could not be saved.'
              )}
            />
            <span>Replies to your posts</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={webPushNotificationPreferences.followedPosts}
              onChange={(event) => setNotificationPreferenceError(
                onSaveWebPushNotificationPreference('followedPosts', event.currentTarget.checked)
                  ? ''
                  : 'Notification preference could not be saved.'
              )}
            />
            <span>New posts from people you follow</span>
          </label>
          {notificationPreferenceError ? <p className="note" role="alert">{notificationPreferenceError}</p> : null}
          <p className="note">All three categories are enabled by default. These local preferences only control notifications; verification, storage, and P2P synchronization continue when a category is disabled. They never request notification permission or enable Web Push, and notifications are shown only if permission is already granted.</p>
          <p className="note">The app verifies and classifies objects before notifying. iOS Home Screen apps require a visible notification for each push, so respecting a disabled category and verifying while the app is closed can make background push delivery unreliable. Mycelium does not show notifications against a disabled preference.</p>
        </section>

        <section>
          <h3>External images</h3>
          <div className="add-peer-card">
            <label>
              <strong>Maximum known external image size (MB)</strong>
              <input
                aria-label="Maximum known external image size (MB)"
                type="number"
                min={0}
                max={MAX_EXTERNAL_IMAGE_LIMIT_MB}
                step={0.1}
                value={externalImageLimitDraft}
                onChange={(event) => {
                  setExternalImageLimitDraft(event.currentTarget.value);
                  setExternalImageLimitError('');
                  setExternalImageLimitSaveStatus('');
                }}
              />
            </label>
            <div className="row" aria-label="External image size presets">
              {[0, 1, DEFAULT_EXTERNAL_IMAGE_LIMIT_MB, 10, 25].map((limit) => (
                <button
                  key={limit}
                  className="btn secondary"
                  type="button"
                  onClick={() => {
                    setExternalImageLimitDraft(String(limit));
                    setExternalImageLimitError('');
                    setExternalImageLimitSaveStatus('');
                  }}
                >
                  {limit} MB
                </button>
              ))}
            </div>
            <p className="note">
              MB uses decimal units (1 MB = 1,000,000 bytes). Images with unknown or larger reported sizes require an explicit load action. Setting this to 0 disables automatic image display. Every loaded image also has a separate 10 MiB hard client-side download cap.
            </p>
            <div className="row">
              <button
                className="btn"
                type="button"
                onClick={() => {
                  const parsed = Number(externalImageLimitDraft);
                  if (!Number.isFinite(parsed) || parsed < 0 || parsed > MAX_EXTERNAL_IMAGE_LIMIT_MB) {
                    setExternalImageLimitError(`Enter a number between 0 and ${MAX_EXTERNAL_IMAGE_LIMIT_MB} MB.`);
                    setExternalImageLimitSaveStatus('');
                    return;
                  }
                  if (!onSaveExternalImageLimit(parsed)) {
                    setExternalImageLimitError('The external image display limit could not be saved.');
                    setExternalImageLimitSaveStatus('');
                    return;
                  }
                  setExternalImageLimitDraft(String(parsed));
                  setExternalImageLimitError('');
                  setExternalImageLimitSaveStatus('External image display limit saved.');
                }}
              >
                Save Image Limit
              </button>
              {externalImageLimitError ? <span className="note" role="alert">{externalImageLimitError}</span> : null}
              {externalImageLimitSaveStatus ? <span className="note" role="status">{externalImageLimitSaveStatus}</span> : null}
            </div>
          </div>
        </section>

        <section>
          <h3>Object storage</h3>
          <div className="add-peer-card">
            <label>
              <strong>Maximum object storage (MB)</strong>
              <input
                aria-label="Maximum object storage (MB)"
                type="number"
                min={MIN_OBJECT_STORAGE_BYTES / BYTES_PER_MB}
                max={MAX_OBJECT_STORAGE_LIMIT_MB}
                step={1}
                value={objectStorageLimitDraft}
                onChange={(event) => {
                  setObjectStorageLimitDraft(event.currentTarget.value);
                  setObjectStorageLimitError('');
                  setObjectStorageLimitSaveStatus('');
                }}
                onBlur={() => {
                  const parsed = parseFrequencyDraft(objectStorageLimitDraft);
                  setObjectStorageLimitDraft(String(
                    parsed !== undefined
                      && parsed >= MIN_OBJECT_STORAGE_BYTES / BYTES_PER_MB
                      && parsed <= MAX_OBJECT_STORAGE_LIMIT_MB
                      ? parsed
                      : objectStorageLimitMb
                  ));
                }}
              />
            </label>
            <p className="note" role="status" aria-live="polite">
              {objectStorageUsedBytes === null
                ? 'Storage usage is being calculated.'
                : `Storage used: ${(objectStorageUsedBytes / BYTES_PER_MB).toFixed(2)} MB of ${objectStorageLimitMb} MB (${((objectStorageUsedBytes / (objectStorageLimitMb * BYTES_PER_MB)) * 100).toFixed(1)}%).`}
            </p>
            <p className="note">Usage includes stored objects, deletion tombstones, and GC observation records. It excludes IndexedDB overhead and unrelated stores. Garbage collection starts near 90% and targets 78%. The default is {DEFAULT_OBJECT_STORAGE_BYTES / BYTES_PER_MB} MB.</p>
            <div className="row">
              <button
                className="btn"
                type="button"
                onClick={() => {
                  const parsed = parseFrequencyDraft(objectStorageLimitDraft);
                  if (parsed === undefined
                    || parsed < MIN_OBJECT_STORAGE_BYTES / BYTES_PER_MB
                    || parsed > MAX_OBJECT_STORAGE_LIMIT_MB) {
                    setObjectStorageLimitError(`Enter a whole number between ${MIN_OBJECT_STORAGE_BYTES / BYTES_PER_MB} and ${MAX_OBJECT_STORAGE_LIMIT_MB} MB.`);
                    setObjectStorageLimitSaveStatus('');
                    return;
                  }
                  if (!onSaveObjectStorageLimit(parsed)) {
                    setObjectStorageLimitError('The object storage limit could not be saved.');
                    setObjectStorageLimitSaveStatus('');
                    return;
                  }
                  setObjectStorageLimitDraft(String(parsed));
                  setObjectStorageLimitError('');
                  setObjectStorageLimitSaveStatus('Object storage limit saved. Garbage collection reevaluated the store.');
                }}
              >Save Storage Limit</button>
              {objectStorageLimitError ? <span className="note" role="alert">{objectStorageLimitError}</span> : null}
              {objectStorageLimitSaveStatus ? <span className="note" role="status">{objectStorageLimitSaveStatus}</span> : null}
            </div>
          </div>
        </section>

        <section>
          <h3>Home feed</h3>
          <div className="add-peer-card">
            <label>
              <strong>Recommendations frequency</strong>
              <div className="row">
                <button
                  className="btn secondary"
                  type="button"
                  aria-label="Decrease Recommendations frequency"
                  onClick={() => {
                    const current = parseFrequencyDraft(recommendationFrequencyDraft) ?? recommendationFrequency;
                    setRecommendationFrequencyDraft(String(Math.max(0, current - 1)));
                    setFrequencyError('');
                    setFrequencySaveStatus('');
                  }}
                >−</button>
                <input
                  aria-label="Recommendations frequency"
                  type="number"
                  min={0}
                  step={1}
                  value={recommendationFrequencyDraft}
                  onChange={(event) => {
                    setRecommendationFrequencyDraft(event.currentTarget.value);
                    setFrequencyError('');
                    setFrequencySaveStatus('');
                  }}
                  onBlur={() => {
                    const parsed = parseFrequencyDraft(recommendationFrequencyDraft);
                    setRecommendationFrequencyDraft(String(parsed ?? recommendationFrequency));
                  }}
                />
                <button
                  className="btn secondary"
                  type="button"
                  aria-label="Increase Recommendations frequency"
                  disabled={(parseFrequencyDraft(recommendationFrequencyDraft) ?? recommendationFrequency) === Number.MAX_SAFE_INTEGER}
                  onClick={() => {
                    const current = parseFrequencyDraft(recommendationFrequencyDraft) ?? recommendationFrequency;
                    setRecommendationFrequencyDraft(String(current + 1));
                    setFrequencyError('');
                    setFrequencySaveStatus('');
                  }}
                >+</button>
              </div>
            </label>
            <p className="note">Inject a recommendation after this many newly eligible posts have been counted (injection happens when the count exceeds this value). Set to 0 to disable recommendation injections.</p>
            <label>
              <strong>Discovery frequency</strong>
              <div className="row">
                <button
                  className="btn secondary"
                  type="button"
                  aria-label="Decrease Discovery frequency"
                  onClick={() => {
                    const current = parseFrequencyDraft(discoveryFrequencyDraft) ?? discoveryFrequency;
                    setDiscoveryFrequencyDraft(String(Math.max(0, current - 1)));
                    setFrequencyError('');
                    setFrequencySaveStatus('');
                  }}
                >−</button>
                <input
                  aria-label="Discovery frequency"
                  type="number"
                  min={0}
                  step={1}
                  value={discoveryFrequencyDraft}
                  onChange={(event) => {
                    setDiscoveryFrequencyDraft(event.currentTarget.value);
                    setFrequencyError('');
                    setFrequencySaveStatus('');
                  }}
                  onBlur={() => {
                    const parsed = parseFrequencyDraft(discoveryFrequencyDraft);
                    setDiscoveryFrequencyDraft(String(parsed ?? discoveryFrequency));
                  }}
                />
                <button
                  className="btn secondary"
                  type="button"
                  aria-label="Increase Discovery frequency"
                  disabled={(parseFrequencyDraft(discoveryFrequencyDraft) ?? discoveryFrequency) === Number.MAX_SAFE_INTEGER}
                  onClick={() => {
                    const current = parseFrequencyDraft(discoveryFrequencyDraft) ?? discoveryFrequency;
                    setDiscoveryFrequencyDraft(String(current + 1));
                    setFrequencyError('');
                    setFrequencySaveStatus('');
                  }}
                >+</button>
              </div>
            </label>
            <p className="note">Inject a Discovery post after this many newly eligible posts have been counted (injection happens when the count exceeds this value). Set to 0 to disable Discovery injections.</p>
            <div className="row">
              <button
                className="btn"
                type="button"
                onClick={() => {
                  const recommendationValue = parseFrequencyDraft(recommendationFrequencyDraft);
                  const discoveryValue = parseFrequencyDraft(discoveryFrequencyDraft);
                  if (recommendationValue === undefined || discoveryValue === undefined) {
                    setFrequencyError('Enter a non-negative whole number for both frequencies.');
                    setFrequencySaveStatus('');
                    return;
                  }
                  onSaveInjectionFrequencies(recommendationValue, discoveryValue);
                  setRecommendationFrequencyDraft(String(recommendationValue));
                  setDiscoveryFrequencyDraft(String(discoveryValue));
                  setFrequencyError('');
                  setFrequencySaveStatus('Home feed settings saved.');
                }}
              >Save Settings</button>
              {frequencyError ? <span className="note" role="alert">{frequencyError}</span> : null}
              {frequencySaveStatus ? <span className="note" role="status">{frequencySaveStatus}</span> : null}
            </div>
          </div>
        </section>

        <section>
          <h3>Bootstrap bindings</h3>
          <p className="note">
            An @handle identifies a Mycelium identity, but does not contain its network address. With discovery disabled, the first connection needs a signed binding from the configured bootstrap source, a verified cached binding, or a manually imported binding. After connecting, authenticated peers can introduce other peers. Export shares this browser's public signed transport address only. Imported bindings are stored as local candidates, not contacts, and are not automatically re-shared. Connecting through them requires the opt-in libp2p runtime. Private/LAN import and browser LAN discovery are not supported pending a policy decision.
          </p>
          <label>
            Paste a signed transport binding JSON
            <textarea
              value={manualBindingDraft}
              onChange={(event) => setManualBindingDraft(event.target.value)}
              aria-label="Signed transport binding JSON to import"
              rows={5}
            />
          </label>
          <div className="row">
            <input
              ref={manualBindingImportInput}
              type="file"
              accept="application/json,.json"
              hidden
              aria-label="Import signed binding JSON file"
              onChange={async (event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (!file) return;
                setManualBindingError('');
                setManualBindingStatus('');
                if (file.size > MAX_MANUAL_BINDING_BYTES) {
                  setManualBindingError('Signed binding files must be no larger than 16 KiB.');
                  return;
                }
                try {
                  await importManualBinding(await file.text());
                } catch (error) {
                  setManualBindingError(error instanceof Error ? error.message : String(error));
                }
              }}
            />
            <button
              className="btn"
              type="button"
              disabled={manualBindingBusy}
              onClick={() => void importManualBinding(manualBindingDraft)}
            >Import signed binding</button>
            <button
              className="btn secondary"
              type="button"
              onClick={() => manualBindingImportInput.current?.click()}
            >Choose JSON file</button>
            <button
              className="btn secondary"
              type="button"
              onClick={() => void exportManualBinding()}
            >Export my signed binding</button>
          </div>
          {manualBindingError ? <p className="note" role="alert">{manualBindingError}</p> : null}
          {manualBindingStatus ? <p className="note" role="status">{manualBindingStatus}</p> : null}
          {exportedBindingQr ? (
            <div className="add-peer-card">
              <p className="note">Scan externally, then paste or import the JSON. This QR contains only the signed public transport binding.</p>
              <img src={exportedBindingQr} alt="QR code for the exported signed transport binding" />
              <textarea
                value={exportedBindingJson}
                readOnly
                aria-label="Exported signed transport binding JSON"
                rows={5}
              />
              <button className="btn secondary" type="button" onClick={() => void copyExportedBinding()}>
                Copy JSON
              </button>
            </div>
          ) : null}
        </section>

        <section>
          <h3>Identity management</h3>
          <p className="note">Identity backups can be exported as plain JSON or encrypted with a passphrase. If you forget the passphrase, the encrypted backup cannot be restored.</p>
          <div className="row">
            <label>
              Export passphrase (leave blank for unencrypted)
              <input
                type="password"
                autoComplete="new-password"
                value={exportPassphrase}
                onChange={(event) => setExportPassphrase(event.target.value)}
                aria-label="Export passphrase"
              />
            </label>
            {exportPassphrase ? (
              <label>
                Confirm export passphrase
                <input
                  type="password"
                  autoComplete="new-password"
                  value={exportPassphraseConfirmation}
                  onChange={(event) => setExportPassphraseConfirmation(event.target.value)}
                  aria-label="Confirm export passphrase"
                />
              </label>
            ) : null}
            <button
              className="btn secondary"
              type="button"
              onClick={async () => {
                setIdentityBackupError('');
                setIdentityBackupStatus('');
                if (exportPassphrase && exportPassphrase.length < 8) {
                  setIdentityBackupError('Use a passphrase with at least 8 characters, or leave it blank for an unencrypted backup.');
                  return;
                }
                if (exportPassphrase && exportPassphrase !== exportPassphraseConfirmation) {
                  setIdentityBackupError('The passphrases do not match.');
                  return;
                }
                try {
                  await onExportIdentity(exportPassphrase);
                  setIdentityBackupStatus('Identity backup download started.');
                } catch (error) {
                  setIdentityBackupError(error instanceof Error ? error.message : String(error));
                }
              }}
            >Export Identity</button>
            <label>
              Import passphrase (only for encrypted backups)
              <input
                type="password"
                autoComplete="current-password"
                value={importPassphrase}
                onChange={(event) => setImportPassphrase(event.target.value)}
                aria-label="Import passphrase"
              />
            </label>
            <input
              ref={identityImportInput}
              type="file"
              accept="application/json,.json"
              hidden
              onChange={async (event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (!file) return;
                setIdentityBackupError('');
                setIdentityBackupStatus('');
                try {
                  await onImportIdentity(file, importPassphrase);
                  setIdentityBackupStatus('Identity imported successfully.');
                } catch (error) {
                  setIdentityBackupError(error instanceof Error ? error.message : String(error));
                }
              }}
            />
            <button className="btn secondary" type="button" onClick={() => identityImportInput.current?.click()}>
              Import Identity
            </button>
            {identityBackupError ? <span className="note" role="alert">{identityBackupError}</span> : null}
            {identityBackupStatus ? <span className="note" role="status">{identityBackupStatus}</span> : null}
            <button className="btn secondary" type="button" onClick={onCreateIdentity}>Create New Identity</button>
            <button className="btn secondary destructive" type="button" onClick={onClearIdentity}>Clear Identity (Log Out)</button>
          </div>
        </section>

        <section>
          <h3>Advanced</h3>
          <div className="add-peer-card">
            <h4>Follow peer by address</h4>
            <p className="note">Enter an @handle or 64-bit peer ID (for example, aa:bb:cc:dd:ee:ff:00:11), or paste a public key.</p>
            <div className="row">
              <input
                value={newPeerAddress}
                onChange={(event) => setNewPeerAddress(event.target.value)}
                placeholder="@PeerHandle or 64-bit peer ID"
                aria-label="Peer address"
              />
              <button
                className="btn"
                type="button"
                onClick={async () => {
                  const normalized = newPeerAddress.trim();
                  if (!normalized) return;
                  const followed = await onAddPeerAddress(normalized);
                  if (followed) {
                    setNewPeerAddress('');
                    setFollowConfirmation(`User ${normalized} followed`);
                    if (followConfirmationTimer.current !== undefined) {
                      window.clearTimeout(followConfirmationTimer.current);
                    }
                    followConfirmationTimer.current = window.setTimeout(() => {
                      setFollowConfirmation('');
                      followConfirmationTimer.current = undefined;
                    }, 3000);
                  }
                }}
              >
                Follow peer
              </button>
            </div>
          </div>
        </section>


      </div>

      <div className="card">
        <section>
          <h3>Diagnostics</h3>
        </section>
        <section>
          <h4>Application</h4>
          <p><strong>Version</strong></p>
          <p className="note">{packageJson.version}</p>
        </section>
        <section>
          <h4>Identity</h4>
          <p><strong>Fingerprint</strong></p>
          <p className="note monospace">{identityId}</p>
          <div className="row">
            <button className="btn secondary" type="button" onClick={() => void handleCopyFingerprint()}>Copy fingerprint</button>
            {identityCopyStatus ? <span className="note" role="status">{identityCopyStatus}</span> : null}
          </div>
          <p><strong>Public key</strong></p>
          <p className="note monospace break-word">{publicKey}</p>
        </section>
        <section>
          <h4>Connection status</h4>
          <div className={`network-status ${tone}`}>
            <span className="status-light" aria-hidden="true" />
            <strong>{summary}</strong>
          </div>
          <p className="note">Network: {connectionStatus}</p>
          <p className="note">Signal: {signallingStatus}</p>
          <p className="note">Peers: {connectedPeers}</p>
          <p className="note">Sync: {syncStatus}</p>
        </section>
        <section>
          <h4>Network Endpoints</h4>
          <p className="note">Resolved runtime endpoints used by this client.</p>
          <p><strong>Signalling</strong></p>
          <p className="monospace break-word">{signalEndpoint}</p>
          <p><strong>Discovery</strong></p>
          <p className="monospace break-word">{discoveryEndpoint}/api/discovery</p>
        </section>
        <section>
          <h4>Diagnostic log</h4>
          <p className="note">Live runtime log of events, discovery fetches, and peer sync activity.</p>
          <div className="row">
            {(['pingPong', 'discovery', 'postRequests', 'objectStorage', 'ice', 'general'] as const).map((category) => (
              <label key={category}>
                <input
                  type="checkbox"
                  checked={logFilters[category]}
                  onChange={() => setLogFilters((current) => ({ ...current, [category]: !current[category] }))}
                />
                {category === 'pingPong' ? 'Ping / pong' : category === 'postRequests' ? 'Post requests' : category === 'objectStorage' ? 'Object storage' : category === 'ice' ? 'ICE' : category[0].toUpperCase() + category.slice(1)}
              </label>
            ))}
          </div>
          <div className="log-box" role="log" aria-live="polite">
            {logs.filter((entry) => logFilters[entry.category]).length === 0 ? (
              <p>No diagnostics yet.</p>
            ) : (
              logs.filter((entry) => logFilters[entry.category]).slice().reverse().map((entry, index) => <p key={`${entry.text}-${index}`}>{entry.text}</p>)
            )}
          </div>
          <div className="row">
            <button className="btn secondary" type="button" onClick={handleCopyDiagnostics}>Copy diagnostics</button>
            <button className="btn secondary" type="button" onClick={onClearLogs}>Clear diagnostics log</button>
          </div>
        </section>
        <section>
          <h4>Local observations</h4>
          <p className="note">Export locally stored connection, FIND-forwarding, and validated object-supply observations. These records are not sent to other peers.</p>
          <div className="row">
            <button
              className="btn secondary"
              type="button"
              onClick={async () => {
                setObservationExportError('');
                setObservationExportStatus('');
                try {
                  await onExportLocalObservations();
                  setObservationExportStatus('Local observations download started.');
                } catch (error) {
                  setObservationExportError(error instanceof Error ? error.message : String(error));
                }
              }}
            >Export Local Observations</button>
            {observationExportError ? <span className="note" role="alert">{observationExportError}</span> : null}
            {observationExportStatus ? <span className="note" role="status">{observationExportStatus}</span> : null}
          </div>
        </section>

      </div>
      {followConfirmation ? (
        <div className="follow-confirmation" role="status" aria-live="polite">
          {followConfirmation}
        </div>
      ) : null}
    </section>
  );
}
