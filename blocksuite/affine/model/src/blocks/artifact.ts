import {
  BlockModel,
  BlockSchemaExtension,
  defineBlockSchema,
} from '@blocksuite/store';
import { z } from 'zod';

const fileId = z.string().regex(/^[a-f0-9]{64}$/);

export const artifactVersions = z
  .array(
    z.object({
      title: z.string().min(1).max(256),
      htmlId: fileId,
      assets: z
        .array(
          z.object({
            name: z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,254}$/),
            id: fileId,
          })
        )
        .max(128),
    })
  )
  .min(1);
export type ArtifactVersion = z.infer<typeof artifactVersions>[number];

export class ArtifactBlockModel extends BlockModel<{ versions: string }> {}

export const ArtifactBlockSchema = defineBlockSchema({
  flavour: 'affine:artifact',
  props: () => ({ versions: '[]' }),
  metadata: {
    version: 1,
    role: 'content',
    parent: ['affine:note'],
    children: [],
  },
  toModel: () => new ArtifactBlockModel(),
});
export const ArtifactBlockSchemaExtension =
  BlockSchemaExtension(ArtifactBlockSchema);
