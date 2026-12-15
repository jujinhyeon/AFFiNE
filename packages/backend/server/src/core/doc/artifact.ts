import { z } from 'zod/v4';

const blobId = z.string().regex(/^[a-f0-9]{64}$/);
export const artifact = z.strictObject({
  title: z.string().trim().min(1).max(256),
  htmlId: blobId,
  assets: z
    .array(
      z.strictObject({
        name: z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,254}$/),
        id: blobId,
      })
    )
    .max(128)
    .refine(
      items => new Set(items.map(a => a.name)).size === items.length,
      'Duplicate asset name'
    ),
});

export const artifactHistory = z.array(artifact).min(1);
export type ArtifactVersion = z.infer<typeof artifact>;
