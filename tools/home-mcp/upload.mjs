import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';

export const uploadTool = {
  name: 'upload_file',
  title: 'Upload a staged attachment',
  description:
    'Upload one file from the uploads directory beside the bridge configuration. Returns a workspace blob URL. Link the URL in the document separately.',
  inputSchema: {
    type: 'object',
    properties: {
      page: { type: 'string', minLength: 1, maxLength: 128 },
      name: { type: 'string', minLength: 1, maxLength: 255 },
    },
    required: ['page', 'name'],
    additionalProperties: false,
  },
};

export async function uploadFile(directory, { page, name }, ticketFor, put) {
  if (
    typeof name !== 'string' ||
    !name ||
    name.length > 255 ||
    name.startsWith('.') ||
    /[/\\\p{Cc}]/u.test(name) ||
    typeof page !== 'string' ||
    !page ||
    page.length > 128
  )
    throw new Error('Invalid upload arguments');
  if (!(await lstat(directory)).isDirectory())
    throw new Error('Invalid upload directory');
  const file = await open(
    join(directory, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  let bytes;
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      !stat.size ||
      stat.size > 100 * 1024 * 1024
    )
      throw new Error('Invalid staged file');
    bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(
        bytes,
        offset,
        bytes.length - offset
      );
      if (!bytesRead) throw new Error('Incomplete file');
      offset += bytesRead;
    }
  } finally {
    await file.close();
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const result = await ticketFor({
    page,
    files: [{ name, size: bytes.length, sha256 }],
  });
  if (result.isError) throw new Error('Ticket rejected');
  const [upload] = JSON.parse(result.content[0].text).uploads;
  if (!upload.ticket || upload.sha256 !== sha256)
    throw new Error('Invalid ticket');
  const response = await put(upload.ticket, bytes).catch(() => null);
  const unconfirmed = {
    unconfirmed: true,
    name,
    sha256,
    size: bytes.length,
    docId: page,
  };
  if (!response || response.status >= 500) {
    return unconfirmed;
  }
  if (!response.ok) throw new Error('Upload rejected');
  const saved = await response.json().catch(() => null);
  if (!saved) return unconfirmed;
  if (
    saved.sha256 !== sha256 ||
    saved.docId !== page ||
    saved.size !== bytes.length
  )
    throw new Error('Invalid response');
  return { name, sha256, size: bytes.length, docId: page, url: saved.url };
}
