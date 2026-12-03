import { defineCollection } from 'astro:content';
import { z } from 'astro/zod';
import { file } from 'astro/loaders';

/**
 * Sentinela usado quando o registro original (docs/README.md) não traz o
 * campo. O valor é permitido pelo schema e contabilizado por
 * scripts/check-content.mjs; nunca deve ser substituído por um dado inventado.
 */
export const TODO = 'TODO(from docs/README.md)';

const text = z.string().trim().min(1);

const urlOrTodo = text.refine(
  (value) => value === TODO || /^https?:\/\/\S+$/.test(value),
  { message: `esperado http(s)://… ou "${TODO}"` },
);

const publication = z
  .object({
    id: text,
    type: z.enum([
      'article-journal',
      'article-conference',
      'presentation',
      'software',
    ]),
    year: z.number().int().min(1900).max(2100),
    venue: text,
    title: text,
    title_pt: text,
    authors: z.array(text).min(1),
    authors_display: text,
    abstract: text,
    keywords: z.array(text).min(1),
    pdf: z.string().trim().min(1).nullable(),
    doi: text,
    external_url: urlOrTodo,
    license: text,
    related: z.array(z.string().trim().min(1)),
  })
  .superRefine((entry, ctx) => {
    if (entry.type === 'software' && entry.pdf !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['pdf'],
        message: 'registro de software não deve ter PDF',
      });
    }
    if (entry.type !== 'software' && entry.pdf === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['pdf'],
        message: 'somente o registro de software pode ter pdf: null',
      });
    }
    if (entry.type === 'presentation' && entry.related.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['related'],
        message: 'apresentação/pôster deve apontar para o artigo relacionado',
      });
    }
  });

const publications = defineCollection({
  loader: file('src/data/publications.yml'),
  schema: publication,
});

export const collections = { publications };
