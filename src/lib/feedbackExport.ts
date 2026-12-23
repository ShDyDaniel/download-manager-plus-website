import type { ZipEntry } from './zip'

export interface FeedbackExportItem {
  id: string
  kind: string
  message: string
  createdAt?: string
  resolved?: boolean
  telegramFileId?: string
  telegramFileIds?: string[]
  telegramLogFileId?: string
  logText?: string
  replies?: { reply: string; at: string }[]
}

/** The pictures of a report. Older ones have a single id. */
export function imageIds(it: FeedbackExportItem): string[] {
  if (it.telegramFileIds?.length) return it.telegramFileIds
  return it.telegramFileId ? [it.telegramFileId] : []
}

const EXT: Record<string, string> = {
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
}

/**
 * Everything the inquiries tab holds, as files: a folder per inquiry with its
 * text, pictures and log, and one JSON of them all. What could not be fetched
 * is written down (missing.txt) and never stops the rest.
 */
export async function collectFeedback(
  items: FeedbackExportItem[],
  getFile: (fileId: string) => Promise<Blob>,
  onProgress?: (done: number, total: number) => void,
): Promise<{ entries: ZipEntry[]; missing: number }> {
  const enc = new TextEncoder()
  const perItem: ZipEntry[][] = items.map(() => [])
  const missing: string[] = []
  let next = 0
  let done = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      const it = items[i]
      const when = (it.createdAt || '').slice(0, 16).replace('T', '_').replace(':', '-') || 'no-date'
      const dir = `${it.resolved ? 'handled' : 'open'}/${when}_${it.kind}_${it.id.slice(0, 6)}`
      const out = perItem[i]
      const { logText, ...rest } = it
      const lines = Object.entries(rest)
        .filter(([k, v]) => v !== null && v !== undefined && v !== '' && !/^(_|telegram|replies|message)/.test(k))
        .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
      const replies = (it.replies || []).map((r) => `\n--- reply ${r.at} ---\n${r.reply}`)
      out.push({
        name: `${dir}/report.txt`,
        data: enc.encode(`${lines.join('\n')}\n\n${it.message}\n${replies.join('\n')}`),
      })
      const add = async (fileId: string, name: (b: Blob) => string, label: string) => {
        try {
          const b = await getFile(fileId)
          out.push({ name: `${dir}/${name(b)}`, data: new Uint8Array(await b.arrayBuffer()) })
        } catch {
          missing.push(`${dir}: ${label}`)
        }
      }
      let n = 0
      for (const id of imageIds(it)) {
        n += 1
        const nth = n
        await add(id, (b) => `picture-${nth}.${EXT[b.type] || 'jpg'}`, `picture ${nth}`)
      }
      if (logText) out.push({ name: `${dir}/log.txt`, data: enc.encode(logText) })
      else if (it.telegramLogFileId) await add(it.telegramLogFileId, () => 'log.txt', 'log')
      done += 1
      onProgress?.(done, items.length)
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker))
  const entries = perItem.flat()
  entries.push({ name: 'all.json', data: enc.encode(JSON.stringify(items, null, 2)) })
  if (missing.length) entries.push({ name: 'missing.txt', data: enc.encode(missing.sort().join('\n')) })
  return { entries, missing: missing.length }
}
