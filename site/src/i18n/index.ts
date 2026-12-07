import enUS from './en-US.json';
import esES from './es-ES.json';
import ptBR from './pt-BR.json';

export const LOCALES = ['pt-BR', 'en-US', 'es-ES'] as const;
export type Locale = (typeof LOCALES)[number];
export type MessageKey = keyof typeof ptBR;

export const MESSAGES: Record<Locale, Record<MessageKey, string>> = {
  'pt-BR': ptBR,
  'en-US': enUS,
  'es-ES': esES,
};

export function isLocale(value: string | null | undefined): value is Locale {
  return LOCALES.includes(value as Locale);
}

export function t(
  key: MessageKey,
  locale: Locale = 'pt-BR',
  params: Record<string, string | number> = {},
): string {
  const message = MESSAGES[locale][key] ?? MESSAGES['pt-BR'][key];
  return message.replace(/\{(\w+)\}/g, (_, name: string) =>
    String(params[name] ?? `{${name}}`),
  );
}
