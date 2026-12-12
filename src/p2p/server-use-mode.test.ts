import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SERVER_USE_MODE,
  isDiscoveryDisabledByQuery,
  loadServerUseMode,
  resolveInitialServerUseMode,
  parseServerUseMode,
  saveServerUseMode,
  SERVER_USE_MODE_STORAGE_KEY
} from './server-use-mode';

describe('server use mode', () => {
  it('defaults to server-assisted when no valid selection is stored', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value)
    };

    expect(DEFAULT_SERVER_USE_MODE).toBe('server-assisted');
    expect(loadServerUseMode(storage)).toBe('server-assisted');
    expect(parseServerUseMode('unexpected')).toBe('server-assisted');
  });

  it('lets discovery=false override a saved server-assisted mode on initial load', () => {
    const storage = {
      getItem: (key: string) => key === SERVER_USE_MODE_STORAGE_KEY ? 'server-assisted' : null
    };

    expect(isDiscoveryDisabledByQuery('?discovery=false')).toBe(true);
    expect(isDiscoveryDisabledByQuery('?discovery=true')).toBe(false);
    expect(resolveInitialServerUseMode('?discovery=false', storage)).toBe('peer-only');
    expect(resolveInitialServerUseMode('?discovery=False', storage)).toBe('peer-only');
    expect(resolveInitialServerUseMode('?discovery=true', storage)).toBe('server-assisted');
    expect(resolveInitialServerUseMode('', storage)).toBe('server-assisted');
  });

  it('persists and restores peer-only and server-assisted selections', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value)
    };

    saveServerUseMode('peer-only', storage);
    expect(values.get(SERVER_USE_MODE_STORAGE_KEY)).toBe('peer-only');
    expect(loadServerUseMode(storage)).toBe('peer-only');

    saveServerUseMode('server-assisted', storage);
    expect(loadServerUseMode(storage)).toBe('server-assisted');
  });

  it('defaults safely if browser storage cannot be read', () => {
    expect(loadServerUseMode({
      getItem: () => { throw new Error('storage unavailable'); }
    })).toBe('server-assisted');
  });
});
