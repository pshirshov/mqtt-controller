import { useCallback, useEffect, useState } from 'react';

export type ThemePreference = 'auto' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_COOKIE_NAME = 'mqtt_theme';
const THEME_COOKIE_MAX_AGE_SECS = 31536000;
const DARK_MEDIA_QUERY = '(prefers-color-scheme: dark)';

export function parseThemePreference(cookieHeader: string): ThemePreference {
  if (cookieHeader.trim() === '') return 'auto';
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (name !== THEME_COOKIE_NAME) continue;
    const value = decodeURIComponent(part.slice(eq + 1).trim());
    if (value === 'auto' || value === 'light' || value === 'dark') return value;
    return 'auto';
  }
  return 'auto';
}

export function formatThemeCookie(preference: ThemePreference): string {
  return `${THEME_COOKIE_NAME}=${preference}; Path=/; Max-Age=${THEME_COOKIE_MAX_AGE_SECS}; SameSite=Lax`;
}

export function resolveTheme(preference: ThemePreference, prefersDark: boolean): ResolvedTheme {
  if (preference === 'light' || preference === 'dark') return preference;
  return prefersDark ? 'dark' : 'light';
}

export function applyTheme(resolved: ResolvedTheme, root: HTMLElement = document.documentElement): void {
  root.dataset.theme = resolved;
  root.style.colorScheme = resolved;
}

export function readThemePreference(doc: Pick<Document, 'cookie'> = document): ThemePreference {
  return parseThemePreference(doc.cookie);
}

export function writeThemePreference(preference: ThemePreference, doc: Pick<Document, 'cookie'> = document): void {
  doc.cookie = formatThemeCookie(preference);
}

export function subscribeSystemTheme(
  media: MediaQueryList,
  onChange: (prefersDark: boolean) => void,
): () => void {
  const handler = (event: MediaQueryListEvent) => onChange(event.matches);
  media.addEventListener('change', handler);
  return () => media.removeEventListener('change', handler);
}

export function useTheme(): {
  preference: ThemePreference;
  resolved: ResolvedTheme;
  setPreference: (next: ThemePreference) => void;
} {
  const [preference, setPreferenceState] = useState<ThemePreference>(() => readThemePreference());
  const [systemDark, setSystemDark] = useState<boolean>(() => window.matchMedia(DARK_MEDIA_QUERY).matches);

  useEffect(() => {
    const media = window.matchMedia(DARK_MEDIA_QUERY);
    setSystemDark(media.matches);
    return subscribeSystemTheme(media, setSystemDark);
  }, []);

  const resolved = resolveTheme(preference, systemDark);

  useEffect(() => {
    applyTheme(resolved);
  }, [resolved]);

  const setPreference = useCallback((next: ThemePreference) => {
    writeThemePreference(next);
    setPreferenceState(next);
    const nextResolved = resolveTheme(next, window.matchMedia(DARK_MEDIA_QUERY).matches);
    applyTheme(nextResolved);
  }, []);

  return { preference, resolved, setPreference };
}
