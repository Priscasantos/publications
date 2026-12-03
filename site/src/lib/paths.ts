/**
 * Resolve um caminho relativo ao site para uma URL que respeita o `base`
 * do Astro (`/publications`).
 *
 * Regra do projeto: nenhuma URL com barra inicial literal em páginas,
 * layouts ou CSS. Tudo que aponta para dentro do site passa por `asset()`.
 */
const BASE_URL = import.meta.env.BASE_URL;

export function asset(relativePath: string): string {
  if (typeof relativePath !== 'string') {
    throw new TypeError('asset() espera uma string de caminho relativo.');
  }

  const base = BASE_URL.endsWith('/') ? BASE_URL : `${BASE_URL}/`;
  const clean = relativePath.replace(/^\/+/, '');

  return clean === '' ? base : `${base}${clean}`;
}
