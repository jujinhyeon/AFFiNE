import { Injectable } from '@nestjs/common';
import { McpAccessMode } from '@prisma/client';
import z from 'zod/v3';
import { toJSONSchema } from 'zod/v4';

import { DocReader, DocWriter } from '../../../core/doc';
import { readDocumentBlock } from '../../../core/doc/structured-edit';
import { PermissionAccess } from '../../../core/permission';
import { DocumentRetrievalService } from '../retrieval/document';
import {
  documentBlockEdits,
  documentBlockRead,
  documentEmojiEdit,
  documentTemplateEdit,
  workspaceOrganizationEdit,
  workspaceOrganizationRead,
  workspaceTableReconciliation,
} from './structured-edit-schema';
import { mcpUploadFile, McpUploadService } from './upload';
import { mcpWritesAvailable, requiresMcpWriteRevision } from './write-policy';

type McpTextContent = {
  type: 'text';
  text: string;
};

export type WorkspaceMcpToolResult = {
  content: McpTextContent[];
  isError?: boolean;
};

export type WorkspaceMcpToolDefinition = {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute: (
    args: Record<string, unknown>,
    options: { signal: AbortSignal }
  ) => Promise<WorkspaceMcpToolResult>;
};

export type WorkspaceMcpServer = {
  name: string;
  version: string;
  tools: WorkspaceMcpToolDefinition[];
};

type InputError = {
  issues: readonly { path: PropertyKey[]; message: string }[];
};

type ToolExecutorInput<T> = {
  name: string;
  title: string;
  description: string;
  parser: {
    safeParse(
      input: unknown
    ): { success: true; data: T } | { success: false; error: InputError };
  };
  inputSchema: Record<string, unknown>;
  execute: (
    args: T,
    options: { signal: AbortSignal }
  ) => Promise<WorkspaceMcpToolResult>;
};

function toolText(text: string): WorkspaceMcpToolResult {
  return {
    content: [{ type: 'text', text }],
  };
}

function toolError(message: string): WorkspaceMcpToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

function toInputError(error: InputError) {
  const details = error.issues
    .map(issue => {
      const path = issue.path.map(String).join('.');
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join('; ');
  return toolError(`Invalid arguments: ${details || 'Invalid input'}`);
}

function abortIfNeeded(
  signal: AbortSignal
): WorkspaceMcpToolResult | undefined {
  if (signal.aborted) return toolError('Request aborted.');
  return;
}

function defineTool<T>(
  config: ToolExecutorInput<T>
): WorkspaceMcpToolDefinition {
  return {
    name: config.name,
    title: config.title,
    description: config.description,
    inputSchema: config.inputSchema,
    execute: async (args, options) => {
      const aborted = abortIfNeeded(options.signal);
      if (aborted) return aborted;

      const parsed = config.parser.safeParse(args ?? {});
      if (!parsed.success) return toInputError(parsed.error);
      return await config.execute(parsed.data, options);
    },
  };
}

@Injectable()
export class WorkspaceMcpProvider {
  constructor(
    private readonly ac: PermissionAccess,
    private readonly reader: DocReader,
    private readonly writer: DocWriter,
    private readonly retrieval: DocumentRetrievalService,
    private readonly uploads: McpUploadService
  ) {}

  async for(
    userId: string,
    workspaceId: string,
    accessMode: McpAccessMode = McpAccessMode.READ_ONLY,
    credentialId?: string
  ): Promise<WorkspaceMcpServer> {
    await this.ac.user(userId).workspace(workspaceId).assert('Workspace.Read');

    const readDocument = defineTool({
      name: 'read_document',
      title: 'Read Document',
      description:
        'Read a document as Markdown, optionally with its revision. Use read_document_block to inspect links and styles in a table cell.',
      parser: z.object({
        docId: z.string(),
        includeRevision: z.boolean().optional(),
        includeBlockIds: z.boolean().optional(),
        includeTemplate: z.boolean().optional(),
        includeIcon: z.boolean().optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          docId: { type: 'string' },
          includeRevision: {
            type: 'boolean',
            description: 'Return JSON with markdown and baseRevision.',
          },
          includeBlockIds: {
            type: 'boolean',
            description:
              'Annotate Markdown with block IDs for update_document_blocks.',
          },
          includeTemplate: {
            type: 'boolean',
            description:
              'Return the template flag and templateRevision for set_document_template.',
          },
          includeIcon: {
            type: 'boolean',
            description:
              'Return the icon and iconRevision for set_document_emoji.',
          },
        },
        required: ['docId'],
        additionalProperties: false,
      },
      execute: async (
        {
          docId,
          includeRevision,
          includeBlockIds,
          includeTemplate,
          includeIcon,
        },
        options
      ) => {
        const notFoundError = toolError(`Doc with id ${docId} not found.`);

        const accessible = await this.ac
          .user(userId)
          .workspace(workspaceId)
          .doc(docId)
          .can('Doc.Read');
        if (!accessible) return notFoundError;

        const abortedAfterPermission = abortIfNeeded(options.signal);
        if (abortedAfterPermission) return abortedAfterPermission;

        const content = await this.reader.getDocMarkdown(
          workspaceId,
          docId,
          includeBlockIds ?? false
        );
        if (!content) return notFoundError;

        const abortedAfterRead = abortIfNeeded(options.signal);
        if (abortedAfterRead) return abortedAfterRead;

        if (
          includeRevision ||
          includeBlockIds ||
          includeTemplate ||
          includeIcon
        ) {
          const template = includeTemplate
            ? await this.writer.getDocTemplate(workspaceId, docId)
            : undefined;
          const icon = includeIcon
            ? await this.writer.getDocIcon(workspaceId, docId)
            : undefined;
          return toolText(
            JSON.stringify({
              markdown: content.markdown,
              baseRevision: content.revision,
              ...(template
                ? {
                    isTemplate: template.isTemplate,
                    templateRevision: template.revision,
                    templateFolderId: template.templateFolderId,
                  }
                : {}),
              ...(icon ? { icon: icon.icon, iconRevision: icon.revision } : {}),
            })
          );
        }
        return toolText(content.markdown);
      },
    });

    const docSearch = defineTool({
      name: 'doc_search',
      title: 'Document Search',
      description:
        'Search persisted workspace documents and return bounded passages with Page or canvas locators. Retrieval strategy is selected by the server and never includes files, blobs, attachments, or the web.',
      parser: z.object({
        query: z.string().trim().min(1).max(2000),
        doc_ids: z.array(z.string().min(1).max(128)).max(50).optional(),
        limit: z.number().int().min(1).max(20).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          doc_ids: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 50,
          },
          limit: { type: 'integer', minimum: 1, maximum: 20 },
        },
        required: ['query'],
        additionalProperties: false,
      },
      execute: async ({ query, doc_ids, limit }, options) => {
        const result = await this.retrieval.search(
          { user: userId, workspace: workspaceId },
          query,
          doc_ids,
          limit ?? 10,
          options.signal
        );
        return toolText(
          JSON.stringify({
            retrieval_mode: result.retrievalMode,
            degraded_reason: result.degradedReason,
            hits: result.hits.map(hit => ({
              doc_id: hit.docId,
              title: hit.title,
              excerpt: hit.excerpt,
              visibility: hit.visibility,
              block_id: hit.blockId,
              element_id: hit.elementId,
              frame_id: hit.frameId,
            })),
          })
        );
      },
    });

    const readBlock = defineTool({
      name: 'read_document_block',
      title: 'Read Document Block',
      description:
        'Read an editable block, including HTML code and preview state, rich text attributes or the dimensions of a table. Pass zero-based cell coordinates to read one table cell.',
      parser: documentBlockRead,
      inputSchema: toJSONSchema(documentBlockRead, { target: 'draft-7' }),
      execute: async ({ docId, blockId, cell }, options) => {
        const notFound = toolError(`Doc with id ${docId} not found.`);
        if (
          !(await this.ac
            .user(userId)
            .workspace(workspaceId)
            .doc(docId)
            .can('Doc.Read'))
        ) {
          return notFound;
        }
        const aborted = abortIfNeeded(options.signal);
        if (aborted) return aborted;
        const doc = await this.reader.getDoc(workspaceId, docId);
        if (!doc) return notFound;
        try {
          return toolText(
            JSON.stringify({
              docId,
              blockId,
              baseRevision: String(doc.timestamp),
              ...readDocumentBlock(doc.bin, blockId, cell),
            })
          );
        } catch (error) {
          return toolError(
            error instanceof Error
              ? error.message
              : 'Unable to read document block.'
          );
        }
      },
    });

    const readOrganization = defineTool({
      name: 'read_workspace_organization',
      title: 'Read Workspace Organization',
      description:
        'Read folders, collections or pinned collections with a revision. Requires workspace administration access.',
      parser: workspaceOrganizationRead,
      inputSchema: toJSONSchema(workspaceOrganizationRead, {
        target: 'draft-7',
      }),
      execute: async ({ kind }, options) => {
        if (
          !(await this.ac
            .user(userId)
            .workspace(workspaceId)
            .can('Workspace.Settings.Update'))
        ) {
          return toolError('Workspace administration access required.');
        }
        const aborted = abortIfNeeded(options.signal);
        if (aborted) return aborted;
        const result = await this.writer.getWorkspaceOrganization(
          workspaceId,
          kind
        );
        return toolText(JSON.stringify(result));
      },
    });

    const tools = [readDocument, docSearch, readBlock, readOrganization];

    if (accessMode === McpAccessMode.READ_WRITE && mcpWritesAvailable()) {
      tools.push(
        defineTool({
          name: 'reconcile_workspace_table',
          title: 'Reconcile Workspace Table',
          description:
            'Copy missing records and properties from a legacy workspace table to the table used by AFFiNE clients. Existing client values take precedence. Requires workspace administration access.',
          parser: workspaceTableReconciliation,
          inputSchema: toJSONSchema(workspaceTableReconciliation, {
            target: 'draft-7',
          }),
          execute: async ({ table }, options) => {
            if (
              !(await this.ac
                .user(userId)
                .workspace(workspaceId)
                .can('Workspace.Settings.Update'))
            ) {
              return toolError('Workspace administration access required.');
            }
            const aborted = abortIfNeeded(options.signal);
            if (aborted) return aborted;
            try {
              const result = await this.writer.reconcileWorkspaceTable(
                workspaceId,
                table,
                userId
              );
              return result.success
                ? toolText(JSON.stringify(result))
                : toolError(
                    JSON.stringify({
                      code: 'REVISION_CONFLICT',
                      currentRevision: result.revision,
                    })
                  );
            } catch (error) {
              return toolError(
                error instanceof Error
                  ? error.message
                  : 'Failed to reconcile workspace table.'
              );
            }
          },
        })
      );
      tools.push(
        defineTool({
          name: 'update_workspace_organization',
          title: 'Update Workspace Organization',
          description:
            'Create or update specified folders, collections or pinned collections at an exact revision. Other entries are preserved.',
          parser: workspaceOrganizationEdit,
          inputSchema: toJSONSchema(workspaceOrganizationEdit, {
            target: 'draft-7',
          }),
          execute: async ({ baseRevision, ...edit }, options) => {
            if (
              !(await this.ac
                .user(userId)
                .workspace(workspaceId)
                .can('Workspace.Settings.Update'))
            ) {
              return toolError('Workspace administration access required.');
            }
            const aborted = abortIfNeeded(options.signal);
            if (aborted) return aborted;
            try {
              const result = await this.writer.updateWorkspaceOrganization(
                workspaceId,
                edit,
                userId,
                baseRevision
              );
              if (!result.success) {
                return toolError(
                  JSON.stringify({
                    code: 'REVISION_CONFLICT',
                    currentRevision: result.currentRevision,
                  })
                );
              }
              return toolText(
                JSON.stringify({
                  success: true,
                  revision: result.currentRevision,
                })
              );
            } catch (error) {
              return toolError(
                error instanceof Error
                  ? error.message
                  : 'Failed to update workspace organization.'
              );
            }
          },
        })
      );
      if (requiresMcpWriteRevision() && credentialId) {
        const requestUpload = defineTool({
          name: 'request_upload',
          title: 'Request attachment uploads',
          description:
            'Request upload tickets for a document. PUT the file bytes with Content-Type application/octet-stream, the same MCP Authorization header, and the returned ticket in X-Affine-Upload-Ticket. Add the returned file URL to the document with update_document and its baseRevision.',
          parser: z.object({
            page: z.string().min(1).max(128),
            files: z.array(mcpUploadFile).min(1).max(20),
          }),
          inputSchema: {
            type: 'object',
            properties: {
              page: { type: 'string' },
              files: {
                type: 'array',
                minItems: 1,
                maxItems: 20,
                items: {
                  type: 'object',
                  properties: {
                    name: { type: 'string' },
                    size: { type: 'integer', minimum: 1 },
                    sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
                  },
                  required: ['name', 'size', 'sha256'],
                  additionalProperties: false,
                },
              },
            },
            required: ['page', 'files'],
            additionalProperties: false,
          },
          execute: async ({ page, files }) => {
            try {
              return toolText(
                JSON.stringify(
                  await this.uploads.request(
                    { id: credentialId, workspaceId, userId },
                    page,
                    files
                  )
                )
              );
            } catch {
              return toolError('Document attachment access denied.');
            }
          },
        });
        tools.push(requestUpload);
      }

      const createDocument = defineTool({
        name: 'create_document',
        title: 'Create Document',
        description:
          'Create a new document in the workspace with the given title and markdown content. Returns the ID of the created document. This tool not support insert or update database block and image yet.',
        parser: z.object({
          title: z.string().min(1),
          content: z.string(),
        }),
        inputSchema: {
          type: 'object',
          properties: {
            title: {
              type: 'string',
              description: 'The title of the new document',
            },
            content: {
              type: 'string',
              description: 'The markdown content for the document body',
            },
          },
          required: ['title', 'content'],
          additionalProperties: false,
        },
        execute: async ({ title, content }, options) => {
          try {
            await this.ac
              .user(userId)
              .workspace(workspaceId)
              .assert('Workspace.CreateDoc');

            const abortedAfterPermission = abortIfNeeded(options.signal);
            if (abortedAfterPermission) return abortedAfterPermission;

            const sanitizedTitle = title.replace(/[\r\n]+/g, ' ').trim();
            if (!sanitizedTitle) throw new Error('Title cannot be empty');
            const strippedContent = content.replace(
              /^[ \t]{0,3}#\s+[^\n]*#*\s*\n*/,
              ''
            );
            const result = await this.writer.createDoc(
              workspaceId,
              sanitizedTitle,
              strippedContent,
              userId
            );

            return toolText(
              JSON.stringify({
                success: true,
                docId: result.docId,
                message: `Document "${title}" created successfully`,
              })
            );
          } catch (error) {
            return toolError(
              `Failed to create document: ${error instanceof Error ? error.message : 'Unknown error'}`
            );
          }
        },
      });

      const updateDocument = defineTool({
        name: 'update_document',
        title: 'Update Document',
        description:
          'Replace an existing document body with Markdown. Use update_document_blocks to edit individual rich text blocks, table cells, or uploaded images.',
        parser: z.object({
          docId: z.string(),
          content: z.string(),
          baseRevision: z.string().min(1).optional(),
        }),
        inputSchema: {
          type: 'object',
          properties: {
            docId: {
              type: 'string',
              description: 'The ID of the document to update',
            },
            baseRevision: {
              type: 'string',
              description: 'The baseRevision returned by read_document.',
            },
            content: {
              type: 'string',
              description:
                'The complete new markdown content for the document body (do NOT include a title H1)',
            },
          },
          required: requiresMcpWriteRevision()
            ? ['docId', 'content', 'baseRevision']
            : ['docId', 'content'],
          additionalProperties: false,
        },
        execute: async ({ docId, content, baseRevision }, options) => {
          const notFoundError = toolError(`Doc with id ${docId} not found.`);

          const accessible = await this.ac
            .user(userId)
            .workspace(workspaceId)
            .doc(docId)
            .can('Doc.Update');
          if (!accessible) return notFoundError;

          const abortedBeforeWrite = abortIfNeeded(options.signal);
          if (abortedBeforeWrite) return abortedBeforeWrite;

          if (!baseRevision && requiresMcpWriteRevision()) {
            return toolError('baseRevision is required.');
          }
          try {
            const result = baseRevision
              ? await this.writer.updateDocAtRevision(
                  workspaceId,
                  docId,
                  content,
                  userId,
                  baseRevision
                )
              : await this.writer.updateDoc(
                  workspaceId,
                  docId,
                  content,
                  userId
                );
            if ('currentRevision' in result && !result.success) {
              return toolError(
                JSON.stringify({
                  code: 'REVISION_CONFLICT',
                  currentRevision: result.currentRevision,
                })
              );
            }
            return toolText(
              JSON.stringify({
                success: true,
                docId,
                ...('currentRevision' in result
                  ? { baseRevision: result.currentRevision }
                  : {}),
                message: 'Document updated successfully',
              })
            );
          } catch (error) {
            return toolError(
              `Failed to update document: ${error instanceof Error ? error.message : 'Unknown error'}`
            );
          }
        },
      });

      const updateDocumentBlocks = defineTool({
        name: 'update_document_blocks',
        title: 'Update Document Blocks',
        description:
          'Use insert_html or update_html with trusted HTML source for the built-in AFFiNE code block with preview on. The preview runs scripts via affine.run. Do not include secrets. Edit rich text, table cells, headings, images and attachment-based artifacts without replacing the document body. Replace a text block with a table when legacy table syntax was stored as plain text. Read with includeBlockIds first. Row and column indices are zero-based and include the heading row. Use upload_file SHA-256 values for htmlId and each asset id. Supply all assets on update. Restore by one-based version. File IDs must come from the same workspace.',
        parser: documentBlockEdits,
        inputSchema: toJSONSchema(documentBlockEdits, { target: 'draft-7' }),
        execute: async ({ docId, baseRevision, edits }, options) => {
          const workspace = this.ac.user(userId).workspace(workspaceId);
          if (!(await workspace.doc(docId).can('Doc.Update'))) {
            return toolError(`Doc with id ${docId} not found.`);
          }
          const images = edits.flatMap(edit => {
            if (
              'runs' in edit ||
              edit.type === 'replace_text_block_with_table'
            ) {
              const runs = 'runs' in edit ? edit.runs : edit.rows.flat(2);
              return runs.flatMap(run =>
                run.inlineImage ? [run.inlineImage.sourceId] : []
              );
            }
            return 'sourceId' in edit && edit.sourceId ? [edit.sourceId] : [];
          });
          try {
            const files = edits.flatMap(edit =>
              'artifact' in edit
                ? [
                    edit.artifact.htmlId,
                    ...edit.artifact.assets.map(asset => asset.id),
                  ]
                : []
            );
            if (files.length) {
              await workspace.assert('Workspace.Blobs.Write');
              await this.uploads.assertArtifactSources(workspaceId, files);
            }
            if (images.length) {
              await workspace.assert('Workspace.Blobs.Write');
              await this.uploads.assertImageSources(workspaceId, images);
            }
            const aborted = abortIfNeeded(options.signal);
            if (aborted) return aborted;
            const result = await this.writer.updateDocBlocksAtRevision(
              workspaceId,
              docId,
              edits,
              userId,
              baseRevision
            );
            if (!result.success) {
              return toolError(
                JSON.stringify({
                  code: 'REVISION_CONFLICT',
                  currentRevision: result.currentRevision,
                })
              );
            }
            return toolText(
              JSON.stringify({
                success: true,
                docId,
                baseRevision: result.currentRevision,
                insertedBlockIds: result.inserted,
              })
            );
          } catch (error) {
            return toolError(
              `Failed to update document blocks: ${error instanceof Error ? error.message : 'Unknown error'}`
            );
          }
        },
      });

      const setDocumentTemplate = defineTool({
        name: 'set_document_template',
        title: 'Set Document Template',
        description:
          'Register or unregister a document as a workspace template. Set templateFolderId to copy the linked template and template descendants together. Read with includeTemplate to obtain its templateRevision.',
        parser: documentTemplateEdit,
        inputSchema: toJSONSchema(documentTemplateEdit, { target: 'draft-7' }),
        execute: async (
          { docId, isTemplate, templateRevision, templateFolderId },
          options
        ) => {
          if (
            !(await this.ac
              .user(userId)
              .workspace(workspaceId)
              .doc(docId)
              .can('Doc.Update'))
          ) {
            return toolError(`Doc with id ${docId} not found.`);
          }
          const aborted = abortIfNeeded(options.signal);
          if (aborted) return aborted;
          try {
            const result = await this.writer.updateDocTemplateAtRevision(
              workspaceId,
              docId,
              isTemplate,
              userId,
              templateRevision,
              templateFolderId
            );
            if (!result.success) {
              return toolError(
                JSON.stringify({
                  code: 'REVISION_CONFLICT',
                  currentTemplateRevision: result.currentRevision,
                })
              );
            }
            return toolText(
              JSON.stringify({
                success: true,
                docId,
                isTemplate,
                templateFolderId,
                templateRevision: result.currentRevision,
              })
            );
          } catch {
            return toolError('Failed to set document template.');
          }
        },
      });

      const updateDocumentMeta = defineTool({
        name: 'update_document_meta',
        title: 'Update Document Metadata',
        description: 'Update document metadata (currently title only).',
        parser: z.object({
          docId: z.string(),
          title: z.string().min(1),
        }),
        inputSchema: {
          type: 'object',
          properties: {
            docId: {
              type: 'string',
              description: 'The ID of the document to update',
            },
            title: {
              type: 'string',
              description: 'The new document title',
            },
          },
          required: ['docId', 'title'],
          additionalProperties: false,
        },
        execute: async ({ docId, title }, options) => {
          const notFoundError = toolError(`Doc with id ${docId} not found.`);

          const accessible = await this.ac
            .user(userId)
            .workspace(workspaceId)
            .doc(docId)
            .can('Doc.Update');
          if (!accessible) return notFoundError;

          const abortedAfterPermission = abortIfNeeded(options.signal);
          if (abortedAfterPermission) return abortedAfterPermission;

          try {
            const sanitizedTitle = title.replace(/[\r\n]+/g, ' ').trim();
            if (!sanitizedTitle) throw new Error('Title cannot be empty');

            await this.writer.updateDocMeta(
              workspaceId,
              docId,
              { title: sanitizedTitle },
              userId
            );

            return toolText(
              JSON.stringify({
                success: true,
                docId,
                message: 'Document title updated successfully',
              })
            );
          } catch (error) {
            return toolError(
              `Failed to update document metadata: ${error instanceof Error ? error.message : 'Unknown error'}`
            );
          }
        },
      });

      const setDocumentEmoji = defineTool({
        name: 'set_document_emoji',
        title: 'Set Document Emoji Icon',
        description:
          'Set the document explorer icon to a single emoji. Read with includeIcon to obtain its iconRevision.',
        parser: documentEmojiEdit,
        inputSchema: toJSONSchema(documentEmojiEdit, { target: 'draft-7' }),
        execute: async ({ docId, emoji, iconRevision }, options) => {
          if (
            !(await this.ac
              .user(userId)
              .workspace(workspaceId)
              .doc(docId)
              .can('Doc.Update'))
          ) {
            return toolError(`Doc with id ${docId} not found.`);
          }
          const aborted = abortIfNeeded(options.signal);
          if (aborted) return aborted;
          try {
            const result = await this.writer.updateDocEmojiAtRevision(
              workspaceId,
              docId,
              emoji,
              userId,
              iconRevision
            );
            if (!result.success) {
              return toolError(
                JSON.stringify({
                  code: 'REVISION_CONFLICT',
                  currentIconRevision: result.currentRevision,
                })
              );
            }
            return toolText(
              JSON.stringify({
                success: true,
                docId,
                emoji,
                iconRevision: result.currentRevision,
              })
            );
          } catch {
            return toolError('Failed to set document emoji.');
          }
        },
      });

      tools.push(
        createDocument,
        updateDocument,
        updateDocumentMeta,
        updateDocumentBlocks,
        setDocumentTemplate,
        setDocumentEmoji
      );
    }

    return {
      name: `AFFiNE MCP Server for Workspace ${workspaceId}`,
      version: '1.0.1',
      tools,
    };
  }
}
