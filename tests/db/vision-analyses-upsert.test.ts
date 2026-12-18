import { describe, it, expect } from 'vitest'
import { createTestTenant } from '../helpers/tenancy-fixture'
import { runWithTenant, type TenantContext } from '@/tenancy/context'
import { imports, products, images, templates, batches, creatives, visionAnalyses } from '@/db/repositories'
import { createDefaultTemplate } from '@/templates/types'
import type { VisionMetadata } from '@/vision/types'

function buildMetadata(sourceHash: string, shotType: VisionMetadata['shot']['type']): VisionMetadata {
  return {
    schemaVersion: 1,
    sourceHash,
    image: { width: 1200, height: 1800 },
    persons: [],
    primaryPersonIndex: null,
    faces: [],
    primaryFaceIndex: null,
    segmentation: { person: null, garment: null },
    garment: { type: 'unknown', box: null } as unknown as VisionMetadata['garment'],
    anchors: {} as unknown as VisionMetadata['anchors'],
    shot: { type: shotType, confidence: 1, reasoning: 'test fixture', signals: {} as any },
    quality: { overall: 1 } as unknown as VisionMetadata['quality'],
    engineVersion: 'test-engine',
    provider: 'test',
    modelVersions: {},
    timings: {},
    durationMs: 1,
    createdAt: new Date().toISOString(),
  }
}

/**
 * Regression for the 2026-12-18 incident: a forced re-analysis of a photo
 * that already has a generated creative silently failed to persist. Root
 * cause was `visionAnalyses.put()` reassigning `id` on conflict — but
 * `creatives.vision_id` references that id with no `ON UPDATE CASCADE`, so
 * SQLite rejected the update with a foreign key violation, which the caller
 * (engine.ts) swallows as a non-fatal cache-write failure. The job then
 * reports success while the database keeps the stale analysis.
 */
describe('visionAnalyses.put — upsert must not break creatives.vision_id', () => {
  it('keeps the same id and updates shot_type when re-analysing a photo that already has a creative', async () => {
    const tenant = createTestTenant('upsert-regression')
    const ctx: TenantContext = { tenantId: tenant.tenantId, userId: tenant.userId, role: 'owner' }

    await runWithTenant(ctx, async () => {
      const sourceHash = 'vision-upsert-regression-hash'
      const imp = imports.create({ name: 'upsert-regression-import' })
      const product = products.upsert({
        importId: imp.id,
        name: 'P',
        slug: 'p',
        folderPath: 'p',
        category: null,
      })
      const image = images.create({
        productId: product.id,
        importId: imp.id,
        sourceHash,
        storageKey: 'k',
        fileName: 'f.jpg',
        relativePath: 'p/f.jpg',
        mimeType: 'image/jpeg',
        byteSize: 10,
        width: 10,
        height: 10,
        exifOrientation: null,
        hasAlpha: false,
        colorSpace: 'srgb',
        capturedAt: null,
        cameraMake: null,
        cameraModel: null,
        position: 0,
        isPrimary: true,
      })
      const template = templates.create({ name: 'T', document: createDefaultTemplate('4:5') })
      const batch = batches.create('upsert-regression-batch')

      const firstAnalysis = visionAnalyses.put(buildMetadata(sourceHash, 'full_body'))

      // A creative now references this exact vision_analyses row, same as a
      // real render job would after the first (correct, at the time) pass.
      creatives.put({
        productId: product.id,
        imageId: image.id,
        templateId: template.id,
        batchId: batch.id,
        sourceHash,
        visionId: firstAnalysis.id,
        storageKey: `${batch.id}/creative.jpg`,
        mimeType: 'image/jpeg',
        width: 10,
        height: 10,
        byteSize: 1,
        framing: null,
        renderMs: 1,
      })

      // Force re-analysis recomputes a corrected shot type — must not throw,
      // and must actually persist.
      const secondAnalysis = visionAnalyses.put(buildMetadata(sourceHash, 'product_only'))

      expect(secondAnalysis.id).toBe(firstAnalysis.id)
      expect(secondAnalysis.payload.shot.type).toBe('product_only')

      const reread = visionAnalyses.find(sourceHash, 'test-engine')
      expect(reread?.payload.shot.type).toBe('product_only')

      const creative = creatives.findByImageAndTemplate(image.id, template.id)
      expect(creative?.visionId).toBe(firstAnalysis.id)
    })
  })
})
