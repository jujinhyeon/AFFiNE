import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import {
  ActionForbidden,
  BlobInvalid,
  CryptoHelper,
  URLHelper,
} from '../../../base';
import { PermissionAccess } from '../../../core/permission';
import { QuotaService } from '../../../core/quota';
import { WorkspaceBlobStorage } from '../../../core/storage';
import { getMime } from '../../../native';

const maxUploadSize = 100 * 1024 * 1024;
const uploadLifetimeMs = 5 * 60 * 1000;

export const mcpUploadFile = z
  .object({
    name: z
      .string()
      .min(1)
      .max(255)
      .refine(
        name =>
          ![...name].some(
            c =>
              c === '/' ||
              c === '\\' ||
              c.charCodeAt(0) < 32 ||
              c.charCodeAt(0) === 127
          )
      ),
    size: z.number().int().positive().max(maxUploadSize),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

type UploadFile = z.infer<typeof mcpUploadFile>;
type UploadCredential = { id: string; workspaceId: string; userId: string };

const uploadTicket = z
  .object({
    purpose: z.literal('mcp-attachment'),
    credentialId: z.string().min(1),
    workspaceId: z.string().min(1),
    docId: z.string().min(1),
    expiresAt: z.number().int(),
    file: mcpUploadFile,
  })
  .strict();

@Injectable()
export class McpUploadService {
  constructor(
    private readonly crypto: CryptoHelper,
    private readonly url: URLHelper,
    private readonly access: PermissionAccess,
    private readonly quota: QuotaService,
    private readonly storage: WorkspaceBlobStorage
  ) {}

  async request(
    credential: UploadCredential,
    docId: string,
    files: UploadFile[]
  ) {
    await this.assertAccess(credential, docId);
    const expiresAt = Date.now() + uploadLifetimeMs;
    const url = new URL(
      `/api/workspaces/${encodeURIComponent(credential.workspaceId)}/mcp/uploads`,
      this.url.baseUrl
    ).href;
    const uploads = files.map(file => {
      const payload = uploadTicket.parse({
        purpose: 'mcp-attachment',
        credentialId: credential.id,
        workspaceId: credential.workspaceId,
        docId,
        expiresAt,
        file,
      });
      const signature = this.crypto.sign(
        Buffer.from(JSON.stringify(payload)).toString('base64url')
      );
      return {
        ...file,
        url,
        expiresAt: new Date(expiresAt).toISOString(),
        ticket: Buffer.from(signature).toString('base64url'),
      };
    });
    return { uploads };
  }

  async complete(credential: UploadCredential, ticket: string, bytes: Buffer) {
    const { file, docId } = this.validateTicket(credential, ticket);
    await this.assertAccess(credential, docId);
    if (
      bytes.length !== file.size ||
      createHash('sha256').update(bytes).digest('hex') !== file.sha256
    ) {
      throw new BlobInvalid('Upload bytes do not match the ticket');
    }

    const { workspaceId } = credential;
    const existing = await this.storage.get(workspaceId, file.sha256);
    if (existing.body) {
      const digest = createHash('sha256');
      for await (const chunk of existing.body) digest.update(chunk);
      if (digest.digest('hex') !== file.sha256) {
        throw new BlobInvalid('Attachment identifier is already used');
      }
    } else {
      const quota = await this.quota.getWorkspaceQuotaCalculator(workspaceId);
      if (quota(file.size)) {
        throw new BlobInvalid('Attachment exceeds the workspace quota');
      }
      const mime = getMime(bytes.subarray(0, 4096));
      await this.storage.put(
        workspaceId,
        file.sha256,
        bytes,
        mime.startsWith('image/') ? mime : undefined
      );
    }
    const url = new URL(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/blobs/${file.sha256}`,
      this.url.baseUrl
    ).href;
    return { ...file, docId, url };
  }

  async assertArtifactSources(workspaceId: string, ids: string[]) {
    for (const key of new Set(ids)) {
      const metadata = await this.storage.head(workspaceId, key);
      if (!metadata?.contentLength || metadata.contentLength > maxUploadSize)
        throw new BlobInvalid(
          'Artifact file is not available in this workspace'
        );
    }
  }

  async assertImageSources(workspaceId: string, sourceIds: string[]) {
    for (const key of new Set(sourceIds)) {
      const metadata = await this.storage.head(workspaceId, key);
      if (metadata?.contentLength && metadata.contentType?.startsWith('image/'))
        continue;
      if (
        metadata?.contentLength &&
        metadata.contentLength <= maxUploadSize &&
        metadata.contentType === 'application/octet-stream'
      ) {
        const { body } = await this.storage.get(workspaceId, key);
        if (body) {
          const chunks: Buffer[] = [];
          let remaining = 4096;
          try {
            for await (const chunk of body) {
              const bytes = Buffer.from(chunk).subarray(0, remaining);
              chunks.push(bytes);
              remaining -= bytes.length;
              if (!remaining) break;
            }
          } finally {
            body.destroy();
          }
          if (getMime(Buffer.concat(chunks)).startsWith('image/')) continue;
        }
      }
      throw new BlobInvalid('Image source is not available in this workspace');
    }
  }

  private validateTicket(credential: UploadCredential, ticket: string) {
    try {
      if (!/^[A-Za-z0-9_-]{1,4096}$/.test(ticket)) throw new Error();
      const signature = Buffer.from(ticket, 'base64url').toString('utf8');
      if (!this.crypto.verify(signature)) throw new Error();
      const [payload] = signature.split(',');
      const parsed = uploadTicket.parse(
        JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
      );
      if (
        parsed.credentialId !== credential.id ||
        parsed.workspaceId !== credential.workspaceId ||
        parsed.expiresAt <= Date.now()
      )
        throw new Error();
      return parsed;
    } catch {
      throw new ActionForbidden('Invalid attachment ticket');
    }
  }

  private async assertAccess(credential: UploadCredential, docId: string) {
    const workspace = this.access
      .user(credential.userId)
      .workspace(credential.workspaceId);
    await workspace.assert('Workspace.Blobs.Write');
    await workspace.doc(docId).assert('Doc.Update');
  }
}
