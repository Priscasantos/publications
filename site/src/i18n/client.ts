import { isLocale, MESSAGES, type Locale } from './index';

const STORAGE_KEY = 'publications-site-locale';
const PDF_LOCALE: Record<Locale, string> = {
  'pt-BR': 'pt-BR',
  'en-US': 'en-US',
  'es-ES': 'es-ES',
};
let locale: Locale = 'pt-BR';

function savedLocale(): Locale {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return isLocale(stored) ? stored : 'pt-BR';
  } catch {
    return 'pt-BR';
  }
}

function message(key: string, params: Record<string, string> = {}): string {
  const dict = MESSAGES[locale] as Record<string, string>;
  const fallback = MESSAGES['pt-BR'] as Record<string, string>;
  return (dict[key] ?? fallback[key] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => params[name] ?? `{${name}}`);
}

function paramsFrom(element: HTMLElement): Record<string, string> {
  const params: Record<string, string> = {};
  for (const attribute of [...element.attributes]) {
    const match = attribute.name.match(/^data-i18n-param-(.+)$/);
    if (match) params[match[1].replace(/-([a-z])/g, (_, char: string) => char.toUpperCase())] = attribute.value;
  }
  return params;
}

function applyLocale(): void {
  document.documentElement.lang = locale;

  document.querySelectorAll<HTMLElement>('[data-i18n]').forEach((element) => {
    const key = element.dataset.i18n;
    if (key) element.textContent = message(key, paramsFrom(element));
  });
  document.querySelectorAll<HTMLElement>('*').forEach((element) => {
    for (const attribute of [...element.attributes]) {
      const match = attribute.name.match(/^data-i18n-attr-(.+)$/);
      if (match) {
        element.setAttribute(match[1], message(attribute.value, paramsFrom(element)));
      }
    }
  });
  document.querySelectorAll<HTMLButtonElement>('[data-locale-choice]').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.localeChoice === locale));
  });
  document.querySelectorAll<HTMLElement>('[data-locale-show]').forEach((element) => {
    element.hidden = element.dataset.localeShow !== locale;
  });

  document.querySelectorAll<HTMLIFrameElement>('[data-pdf-viewer]').forEach((frame) => {
    const url = new URL(frame.src, window.location.href);
    const hash = new URLSearchParams(url.hash.slice(1));
    hash.set('locale', PDF_LOCALE[locale]);
    url.hash = hash.toString();
    if (frame.src !== url.toString()) frame.src = url.toString();
  });

  document.dispatchEvent(new CustomEvent('site-locale-change', { detail: { locale } }));
}

function chooseLocale(next: string): void {
  if (!isLocale(next)) return;
  locale = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    // O seletor ainda funciona nesta página se o navegador bloquear armazenamento.
  }
  applyLocale();
}

locale = savedLocale();
document.querySelectorAll<HTMLButtonElement>('[data-locale-choice]').forEach((button) => {
  button.addEventListener('click', () => chooseLocale(button.dataset.localeChoice ?? ''));
});
applyLocale();
