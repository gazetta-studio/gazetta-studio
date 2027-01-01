/**
 * `exists()` on a bucket or container that doesn't exist answers false, the
 * way the filesystem provider answers ENOENT: nothing can exist in it. Any
 * other storage error still propagates. `gazetta validate` checks public
 * targets for sensitive state without creating the bucket first (#1577), so
 * a target that was never published must read as empty, not as an error.
 */
import { HeadObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'
import { BlobClient, ContainerClient } from '@azure/storage-blob'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAzureBlobProvider } from '../src/providers/azure-blob.js'
import { createS3Provider } from '../src/providers/s3.js'

afterEach(() => vi.restoreAllMocks())

function namedError(name: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(name), { name, ...extra })
}

function s3(listError: Error) {
  vi.spyOn(S3Client.prototype, 'send').mockImplementation(async (cmd: unknown) => {
    if (cmd instanceof HeadObjectCommand) throw namedError('NotFound')
    if (cmd instanceof ListObjectsV2Command) throw listError
    throw new Error(`unexpected command ${(cmd as object).constructor.name}`)
  })
  return createS3Provider({ endpoint: 'http://fake', bucket: 'typo', accessKeyId: 'k', secretAccessKey: 's' })
}

describe('S3 provider exists', () => {
  it('answers false when the bucket does not exist', async () => {
    expect(await s3(namedError('NoSuchBucket')).exists('.gazetta/history')).toBe(false)
  })

  it('propagates any other error', async () => {
    await expect(s3(namedError('AccessDenied')).exists('.gazetta/history')).rejects.toThrow('AccessDenied')
  })
})

function azure(listError: Error) {
  vi.spyOn(BlobClient.prototype, 'exists').mockResolvedValue(false)
  vi.spyOn(ContainerClient.prototype, 'listBlobsFlat').mockImplementation(() => {
    const iter = {
      [Symbol.asyncIterator]() {
        return iter
      },
      async next(): Promise<IteratorResult<never>> {
        throw listError
      },
      byPage() {
        return iter
      },
    }
    return iter as unknown as ReturnType<ContainerClient['listBlobsFlat']>
  })
  return createAzureBlobProvider({ connectionString: 'UseDevelopmentStorage=true', container: 'typo' })
}

describe('Azure Blob provider exists', () => {
  it('answers false when the container does not exist', async () => {
    const err = namedError('RestError', { statusCode: 404, code: 'ContainerNotFound' })
    expect(await azure(err).exists('.gazetta/history')).toBe(false)
  })

  it('propagates any other error', async () => {
    const err = namedError('RestError', { statusCode: 403, code: 'AuthorizationFailure' })
    await expect(azure(err).exists('.gazetta/history')).rejects.toThrow('RestError')
  })
})
