import { english } from './messages.ts';

type Language = 'en' | 'zh-CN';
export type Message = keyof typeof english;
const key = 'trifold-language';

function savedLanguage(): Language | null {
  try {
    const saved = localStorage.getItem(key);
    if (saved === 'en' || saved === 'zh-CN') return saved;
  } catch {
    // Private browsing may deny storage access.
  }
  return null;
}

let preference = savedLanguage();

export function language(): Language {
  if (preference) return preference;
  if (typeof window === 'undefined') return 'zh-CN';
  return /^zh(?:-|$)/i.test(navigator.language) ? 'zh-CN' : 'en';
}

export function languagePreference() {
  return preference ?? 'auto';
}

export function setLanguage(value: string) {
  preference = value === 'en' || value === 'zh-CN' ? value : null;
  try {
    if (preference) localStorage.setItem(key, preference);
    else localStorage.removeItem(key);
  } catch {
    // The in-memory preference still works for the lifetime of the page.
  }
  window.dispatchEvent(new Event('trifold-language'));
}

export function subscribeLanguage(refresh: () => void) {
  window.addEventListener('languagechange', refresh);
  window.addEventListener('trifold-language', refresh);
  return () => {
    window.removeEventListener('languagechange', refresh);
    window.removeEventListener('trifold-language', refresh);
  };
}

// Only UI literals are keys. Never translate interpolated user content.
export function tr(message: Message, ...values: (string | number)[]): string {
  const text = language() === 'en' ? english[message] : message;
  return values.length ? text.replace(/\{(\d+)\}/g, (_, i) => String(values[i])) : text;
}
