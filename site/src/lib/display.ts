import type { PublicationType } from './publications';
import { t, type MessageKey } from '../i18n';

/** Deve permanecer idêntico ao sentinela definido em src/content.config.ts. */
const TODO = 'TODO(from docs/README.md)';

/** Texto neutro para campos ausentes na fonte — nunca inventa metadados. */
export const UNKNOWN = 'Não informado na fonte';

export function isTodo(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim() === TODO;
}

/** Texto seguro para exibição: sentinela, vazio e nulo viram rótulo neutro. */
export function present(
  value: string | null | undefined,
  fallback = UNKNOWN,
): string {
  if (!value || isTodo(value)) return fallback;
  return value;
}

/** Link externo só é renderizado quando a fonte traz uma URL real. */
export function externalHref(value: string | null | undefined): string | null {
  if (!value || isTodo(value)) return null;
  return /^https?:\/\/\S+$/.test(value) ? value : null;
}

export function typeMessageKey(type: PublicationType): MessageKey {
  switch (type) {
    case 'article-journal':
      return 'publicationType.journal';
    case 'article-conference':
      return 'publicationType.conference';
    case 'presentation':
      return 'publicationType.presentation';
    case 'software':
      return 'publicationType.software';
  }
}

export function typeLabel(type: PublicationType): string {
  return t(typeMessageKey(type));
}
