import fs from 'fs/promises'
import path from 'path'
import crypto from 'crypto'
import sharp from 'sharp'
import { describe, it, expect } from 'vitest'
import { createTestTenant } from '../helpers/tenancy-fixture'
import { runWithTenant, type TenantContext } from '@/tenancy/context'
import { imports } from '@/db/repositories'
import { tenantTmpDir } from '@/storage/media-store'
import { ingestFiles, type IncomingFile } from '@/import/import-service'

/**
 * User request (2026-12-16): identical bytes exported under two different
 * product filenames (a real mistake in their source photoshoot, confirmed
 * by hashing every file in the folder) were being silently skipped as
 * "duplicates" even though each name is a distinct, intentionally-named
 * product photo. Only a true re-upload of the exact same name/path AND
 * bytes should be treated as a duplicate and skipped.
 */
async function writeTempFile(bytes: Buffer, name: string): Promise<string> {
  const dir = tenantTmpDir()
  await fs.mkdir(dir, { recursive: true })
  const tempPath = path.join(dir, `test-${crypto.randomBytes(6).toString('hex')}-${name}`)
  await fs.writeFile(tempPath, bytes)
  return tempPath
}

async function makeIncoming(bytes: Buffer, relativePath: string, fileName: string): Promise<IncomingFile> {
  return {
    relativePath,
    fileName,
    mimeType: 'image/jpeg',
    tempPath: await writeTempFile(bytes, fileName),
    sourceHash: crypto.createHash('sha256').update(bytes).digest('hex'),
    byteSize: bytes.length,
  }
}

describe('duplicate detection scoped to name/path, not bytes alone', () => {
  it('imports two distinctly-named files with identical bytes as separate images', async () => {
    const tenant = await createTestTenant('DedupDifferentNames')
    const ctx: TenantContext = { tenantId: tenant.tenantId, userId: tenant.userId, role: 'owner' }
    const photo = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#445566' } })
      .jpeg()
      .toBuffer()

    const results = await runWithTenant(ctx, async () => {
      const importId = imports.create({ name: 'DedupDifferentNames' }).id
      const fileA = await makeIncoming(photo, 'same-product/kurta-set-k07.jpg', 'kurta-set-k07.jpg')
      const fileB = await makeIncoming(
        photo,
        'same-product/kurta-set-with-dupatta-kd7.jpg',
        'kurta-set-with-dupatta-kd7.jpg'
      )
      return ingestFiles(importId, [fileA, fileB])
    })

    expect(results[0].outcome.status).toBe('imported')
    expect(results[1].outcome.status).toBe('imported')
    // Two distinct image rows, not one row reused for both names.
    const idA = results[0].outcome.status === 'imported' ? results[0].outcome.imageId : null
    const idB = results[1].outcome.status === 'imported' ? results[1].outcome.imageId : null
    expect(idA).not.toBeNull()
    expect(idA).not.toBe(idB)
  })

  it('still treats a re-upload of the exact same name/path and bytes as a duplicate', async () => {
    const tenant = await createTestTenant('DedupSameNameRerun')
    const ctx: TenantContext = { tenantId: tenant.tenantId, userId: tenant.userId, role: 'owner' }
    const photo = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#998877' } })
      .jpeg()
      .toBuffer()

    const { firstOutcome, secondOutcome } = await runWithTenant(ctx, async () => {
      const importId = imports.create({ name: 'DedupSameNameRerun' }).id

      const first = await makeIncoming(photo, 'same-product/look-01.jpg', 'look-01.jpg')
      const firstResults = await ingestFiles(importId, [first])

      const second = await makeIncoming(photo, 'same-product/look-01.jpg', 'look-01.jpg')
      const secondResults = await ingestFiles(importId, [second])

      return { firstOutcome: firstResults[0].outcome, secondOutcome: secondResults[0].outcome }
    })

    expect(firstOutcome.status).toBe('imported')
    expect(secondOutcome.status).toBe('duplicate')
  })
})
