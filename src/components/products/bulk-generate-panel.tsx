'use client'

/**
 * Bulk "one template, everything in view" generate + download for the
 * Products page.
 *
 * Distinct from the Rules-based Generate page on purpose: this is a
 * deliberate override ("apply this exact design to every one of these
 * products"), not rule resolution, and it is scoped to whatever the
 * Products page's own search/master-folder filters currently show — the
 * same scope the operator is already looking at, not a separate selection
 * step.
 *
 * Uses the same batch queue and progress-polling pattern as
 * `ProductGeneratePanel` (the per-product version on the product detail
 * page) and `getBatchProgress` on the Generate page — no parallel execution
 * path, just a different scope.
 */

import * as React from 'react'
import useSWR from 'swr'
import { toast } from 'sonner'
import { Ban, Download, Loader2, Play } from 'lucide-react'
import { fetcher, patchJson, postJson } from '@/lib/api'
import { jitterMs } from '@/lib/polling'
import { Button, Panel, Progress, Select } from '@/components/ui/primitives'
import type { BatchRecord, TemplateRecord } from '@/db/types'
import {
  DEFAULT_EXPORT_SETTINGS,
  ExportOptionsFields,
  exportQueryString,
  type ExportSettings,
} from '@/components/creatives/export-options'

export function BulkGeneratePanel({
  search,
  importId,
  productCount,
  onGenerated,
}: {
  /** Current Products-page filters — the bulk action's scope. */
  search: string
  importId: string
  /** How many products currently match, just for the button's label. */
  productCount: number
  onGenerated: () => void
}) {
  const { data } = useSWR<{ templates: TemplateRecord[] }>('/api/templates?active=true', fetcher)
  const templates = data?.templates ?? []

  const [templateId, setTemplateId] = React.useState('')
  const [starting, setStarting] = React.useState(false)
  const [batchId, setBatchId] = React.useState<string | null>(null)
  // The batch a completed download link should point at. Kept separate from
  // `batchId` (which clears back to null once a run finishes) so the
  // Download button survives after the progress bar disappears — "always
  // reflects the latest generation" only needs the last completed run, not
  // a history of every one.
  const [downloadBatchId, setDownloadBatchId] = React.useState<string | null>(null)
  const [exportSettings, setExportSettings] = React.useState<ExportSettings>(DEFAULT_EXPORT_SETTINGS)

  const { data: progress, mutate: refreshProgress } = useSWR<{
    batch: BatchRecord
    waitingForWorker: boolean
  }>(batchId ? `/api/batches/${batchId}` : null, fetcher, {
    refreshInterval: latest =>
      latest?.batch.status === 'running' || latest?.batch.status === 'queued' ? jitterMs(1200) : 0,
    onSuccess: latest => {
      const status = latest.batch.status
      if (status === 'completed' || status === 'failed' || status === 'cancelled') {
        onGenerated()
        if (latest.batch.completedJobs > 0) setDownloadBatchId(latest.batch.id)
        setBatchId(null)
      }
    },
  })

  const [stopping, setStopping] = React.useState(false)

  const stop = async () => {
    if (!batchId) return
    setStopping(true)
    try {
      await patchJson(`/api/batches/${batchId}`, { action: 'cancel' })
      toast.success('Generation stopped')
      refreshProgress()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not stop')
    } finally {
      setStopping(false)
    }
  }

  const running = !!batchId

  const start = async () => {
    if (!templateId) return
    setStarting(true)
    try {
      const body = await postJson<{ batch: BatchRecord; queued: number; message?: string }>(
        '/api/generate',
        {
          search: search || undefined,
          importId: importId || undefined,
          templateId,
          allImages: true,
        }
      )
      if (body.queued === 0) {
        toast.warning(body.message ?? 'Nothing to generate for the products currently shown.')
        return
      }
      toast.success(`Generating ${body.queued} image${body.queued === 1 ? '' : 's'}`)
      setBatchId(body.batch.id)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not start')
    } finally {
      setStarting(false)
    }
  }

  const scopeLabel =
    search || importId
      ? `the ${productCount} product${productCount === 1 ? '' : 's'} currently shown`
      : `all ${productCount} product${productCount === 1 ? '' : 's'}`

  return (
    <Panel>
      <div className="flex flex-wrap items-center gap-2 px-4 py-3">
        <Select
          aria-label="Design"
          value={templateId}
          onChange={e => setTemplateId(e.target.value)}
          className="h-8 w-52 text-xs"
          disabled={running}
        >
          <option value="">Choose a design…</option>
          {templates.map(template => (
            <option key={template.id} value={template.id}>
              {template.name}
            </option>
          ))}
        </Select>

        <Button size="sm" variant="primary" onClick={start} disabled={!templateId || starting || running}>
          {starting || running ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
          {running ? 'Generating…' : 'Generate'}
        </Button>

        {running && (
          <Button size="sm" variant="ghost" onClick={stop} disabled={stopping}>
            <Ban size={13} /> Stop
          </Button>
        )}

        {downloadBatchId && !running && (
          <>
            <ExportOptionsFields settings={exportSettings} onChange={setExportSettings} />
            <a
              href={`/api/creatives/download?batchId=${downloadBatchId}&layout=catalog${exportQueryString(
                exportSettings
              ).replace('?', '&')}`}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--color-accent)] px-3 text-xs font-medium text-[var(--color-accent-ink)] transition-colors hover:brightness-110"
            >
              <Download size={13} />
              Download
            </a>
          </>
        )}

        <span className="text-[11px] text-[var(--color-ink-subtle)]">
          Applies to {scopeLabel}, all photos.
        </span>
      </div>

      {running && progress && (
        <div className="space-y-1.5 border-t border-[var(--color-border)] px-4 py-3">
          <Progress
            value={
              progress.batch.totalJobs > 0
                ? progress.batch.completedJobs / progress.batch.totalJobs
                : 0
            }
          />
          <p className="numeric text-[11px] text-[var(--color-ink-subtle)]">
            {progress.batch.completedJobs}/{progress.batch.totalJobs} done
            {progress.batch.failedJobs > 0 && ` · ${progress.batch.failedJobs} failed`}
          </p>
          {progress.waitingForWorker && (
            <p className="flex items-center gap-1.5 text-[11px] text-[var(--color-ink-subtle)]">
              <Loader2 size={11} className="animate-spin" />
              Waiting for a free worker…
            </p>
          )}
        </div>
      )}
    </Panel>
  )
}
