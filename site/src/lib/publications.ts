import { getCollection, type CollectionEntry } from 'astro:content';
import coversJson from '../assets/covers/covers.json';
import { asset } from './paths';

export type Publication = CollectionEntry<'publications'>;
export type PublicationData = Publication['data'];
export type PublicationType = PublicationData['type'];
export type PublicationTier = 'A' | 'B';

export interface CoverRecord {
  id: string;
  sourcePdf: string;
  sourceSha256: string;
  bytes: number;
  pages: number;
  width: number;
  height: number;
}

/** Limite do portão de tamanho: até 15 MiB o PDF abre no leitor inline. */
export const TIER_LIMIT_BYTES = 15 * 1024 * 1024;

const covers = coversJson as CoverRecord[];
const coverByPdf = new Map(covers.map((cover) => [cover.sourcePdf, cover]));
const coverById = new Map(covers.map((cover) => [cover.id, cover]));

/**
 * Classifica o PDF pelo tamanho do arquivo original:
 * - 'A' até 15 MiB (leitor inline);
 * - 'B' acima de 15 MiB (capa + abrir/baixar, sem viewer).
 * `null` (registro de software sem PDF) não tem tier.
 */
export function tier(pdf: string | null): PublicationTier | null {
  if (pdf === null) return null;

  const cover = coverByPdf.get(pdf);
  if (!cover) {
    throw new Error(
      `PDF sem metadados de capa: ${pdf}. Rode "npm run covers".`,
    );
  }

  return cover.bytes <= TIER_LIMIT_BYTES ? 'A' : 'B';
}

/** URL base-aware do PDF publicado em dist/docs. */
export function pdfUrl(pdf: string | null): string | null {
  return pdf === null ? null : asset(pdf);
}

/** URL base-aware da página de detalhe da publicação. */
export function detailUrl(id: string): string {
  return asset(`publicacoes/${id}/`);
}

/** URL base-aware do leitor inline. */
export function readerUrl(id: string): string {
  return asset(`publicacoes/${id}/ler/`);
}

/** Nome do arquivo de capa gerado por scripts/build-covers.mjs. */
export function coverFileName(id: string): string {
  return `${id}.webp`;
}

/** Metadados da capa gerada (ou undefined se a capa ainda não existe). */
export function coverFor(id: string): CoverRecord | undefined {
  return coverById.get(id);
}

function byYearThenTitle(a: Publication, b: Publication): number {
  if (a.data.year !== b.data.year) return a.data.year - b.data.year;
  return a.data.title.localeCompare(b.data.title, 'pt-BR');
}

/** Todas as 14 entradas, em ordem crescente de ano e título. */
export async function getAllPublications(): Promise<Publication[]> {
  const entries = await getCollection('publications');
  return [...entries].sort(byYearThenTitle);
}

/** Uma das quatro seções do registro. */
export async function getPublicationsByType(
  type: PublicationType,
): Promise<Publication[]> {
  const entries = await getAllPublications();
  return entries.filter((entry) => entry.data.type === type);
}

export function getJournalArticles(): Promise<Publication[]> {
  return getPublicationsByType('article-journal');
}

export function getConferenceArticles(): Promise<Publication[]> {
  return getPublicationsByType('article-conference');
}

export function getPresentations(): Promise<Publication[]> {
  return getPublicationsByType('presentation');
}

export function getSoftware(): Promise<Publication[]> {
  return getPublicationsByType('software');
}

/** Busca por id; retorna undefined quando não existe. */
export async function getPublicationById(
  id: string,
): Promise<Publication | undefined> {
  const entries = await getAllPublications();
  return entries.find((entry) => entry.id === id);
}

/** Resolve os ids de `related` para entradas completas. */
export async function getRelated(
  publication: Publication,
): Promise<Publication[]> {
  if (publication.data.related.length === 0) return [];

  const entries = await getAllPublications();
  const byId = new Map(entries.map((entry) => [entry.id, entry]));

  return publication.data.related.map((id) => {
    const related = byId.get(id);
    if (!related) {
      throw new Error(
        `relacionamento inexistente em "${publication.id}": ${id}`,
      );
    }
    return related;
  });
}
