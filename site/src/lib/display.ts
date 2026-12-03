import type { PublicationType } from './publications';

/** Deve permanecer idêntico ao sentinela definido em src/content.config.ts. */
const TODO = 'TODO(from docs/README.md)';

/** Texto neutro para campos ausentes na fonte — nunca inventa metadados. */
export const UNKNOWN = 'Não informado na fonte';

const numberFormat = new Intl.NumberFormat('pt-BR', {
  maximumFractionDigits: 1,
});
const exactNumberFormat = new Intl.NumberFormat('pt-BR');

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

export function formatBytes(bytes: number): string {
  return `${numberFormat.format(bytes / (1024 * 1024))} MiB`;
}

export function formatExactBytes(bytes: number): string {
  return exactNumberFormat.format(bytes);
}

export function typeLabel(type: PublicationType): string {
  switch (type) {
    case 'article-journal':
      return 'Artigo em periódico';
    case 'article-conference':
      return 'Artigo em anais de evento';
    case 'presentation':
      return 'Apresentação/pôster';
    case 'software':
      return 'Registro de software';
  }
}
