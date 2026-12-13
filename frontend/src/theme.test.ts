import { describe, expect, it } from 'vitest';
import {
  formatThemeCookie,
  parseThemePreference,
  readThemePreference,
  resolveTheme,
  subscribeSystemTheme,
  writeThemePreference,
} from './theme';

describe('theme cookie and resolution', () => {
  it('defaults to auto when cookie is missing, empty, or invalid', () => {
    expect(parseThemePreference('')).toBe('auto');
    expect(parseThemePreference('other=1; session=abc')).toBe('auto');
    expect(parseThemePreference('mqtt_theme=sepia')).toBe('auto');
    expect(parseThemePreference('mqtt_theme=')).toBe('auto');
  });

  it('parses valid theme values from multi-cookie headers', () => {
    expect(parseThemePreference('foo=bar; mqtt_theme=dark; baz=qux')).toBe('dark');
    expect(parseThemePreference('mqtt_theme=light')).toBe('light');
    expect(parseThemePreference('a=1; mqtt_theme=auto')).toBe('auto');
  });

  it('formats cookie with Path, Max-Age, and SameSite=Lax and round-trips via document mock', () => {
    const formatted = formatThemeCookie('dark');
    expect(formatted).toBe('mqtt_theme=dark; Path=/; Max-Age=31536000; SameSite=Lax');

    const fakeDoc = { cookie: '' };
    writeThemePreference('light', fakeDoc);
    expect(fakeDoc.cookie).toBe('mqtt_theme=light; Path=/; Max-Age=31536000; SameSite=Lax');
    expect(readThemePreference(fakeDoc)).toBe('light');
  });

  it('resolves explicit preferences independently of OS scheme and follows OS scheme in auto mode', () => {
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('light', false)).toBe('light');
    expect(resolveTheme('dark', true)).toBe('dark');
    expect(resolveTheme('dark', false)).toBe('dark');
    expect(resolveTheme('auto', true)).toBe('dark');
    expect(resolveTheme('auto', false)).toBe('light');
  });

  it('reacts to live matchMedia preference changes and cleans up listener', () => {
    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    const media = {
      matches: false,
      addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        if (typeof listener === 'function') listeners.add(listener as (event: MediaQueryListEvent) => void);
      },
      removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        if (typeof listener === 'function') listeners.delete(listener as (event: MediaQueryListEvent) => void);
      },
    } as unknown as MediaQueryList;

    const observed: boolean[] = [];
    const unsubscribe = subscribeSystemTheme(media, value => observed.push(value));
    for (const listener of listeners) listener({ matches: true } as MediaQueryListEvent);
    for (const listener of listeners) listener({ matches: false } as MediaQueryListEvent);
    expect(observed).toEqual([true, false]);

    unsubscribe();
    expect(listeners.size).toBe(0);
  });
});
