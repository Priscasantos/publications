/**
 * Capas são assets locais; o Vite emite URLs base-aware (`/publications/...`)
 * no build estático. O mapa é explícito para não depender de concatenação de
 * caminhos de barrel em pages/components.
 */
const coverModules = import.meta.glob<string>(
  '../assets/covers/*.webp',
  { eager: true, query: '?url', import: 'default' },
);

export function coverUrl(id: string): string {
  const key = `../assets/covers/${id}.webp`;
  const url = coverModules[key];
  if (!url) {
    throw new Error(`Capa não encontrada para "${id}". Rode "npm run covers".`);
  }
  return url;
}
