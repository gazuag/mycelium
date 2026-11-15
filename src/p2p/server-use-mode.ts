export type ServerUseMode = 'server-assisted' | 'peer-only';

export const SERVER_USE_MODE_STORAGE_KEY = 'myceliumServerUseMode';
export const DEFAULT_SERVER_USE_MODE: ServerUseMode = 'server-assisted';

export function parseServerUseMode(value: string | null): ServerUseMode {
  return value === 'peer-only' || value === 'server-assisted'
    ? value
    : DEFAULT_SERVER_USE_MODE;
}

export function loadServerUseMode(
  storage?: Pick<Storage, 'getItem'>
): ServerUseMode {
  try {
    return parseServerUseMode((storage ?? localStorage).getItem(SERVER_USE_MODE_STORAGE_KEY));
  } catch {
    return DEFAULT_SERVER_USE_MODE;
  }
}

export function saveServerUseMode(
  mode: ServerUseMode,
  storage: Pick<Storage, 'setItem'> = localStorage
): void {
  storage.setItem(SERVER_USE_MODE_STORAGE_KEY, mode);
}
