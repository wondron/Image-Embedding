import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IndexedImage, IndexUrlResult } from '../../entities/image'
import type { Scene } from '../../entities/scene'
import { fromPredictResponse, type SearchImage } from '../../entities/search-result'
import { ApiError } from '../../shared/api'
import {
  ImportCancelled, addressLabels, failedImport, importAnnotation, importCounts, importResult, importUrls, importableResults, isImportableResult,
  reasonText, storedImport, storedLibraryItem, withStoredImage, type ResultImport,
} from '.'

const size = (px: number) => `https://p11.example/pumpkin~${px}x${px}.jpeg`
/** A 现网 Global result as the app reads it: the original and FlyB's four thumbnail sizes. */
function globalResult(fields: Record<string, unknown> = {}): SearchImage {
  return fromPredictResponse({ ok: true, trace_id: 't', result: [{
    tags: '永佳 青贝贝南瓜', description: '', original_url: 'https://p3.example/pumpkin', similarity: null,
    details: { rank: 1, page_url: 'https://shop.example/486793', site: { Hostname: '合丰' }, document_info: null, images: [{
      image_url: 'https://p3.example/pumpkin', width: 800, height: 800,
      thumbnail_url: { Tiny: size(112), Small: size(224), Medium: size(448), Large: size(896) },
    }] },
    ...fields,
  }] }).items[0]
}
const card = (fields: Partial<SearchImage>): SearchImage => ({ ...globalResult(), ...fields })

const image = (fields: Partial<IndexedImage> = {}): IndexedImage => ({
  id: '00000000-0000-4000-8000-000000000001', filename: '永佳 青贝贝南瓜', imageUrl: 'https://s3.example/t/1.webp', originalUrl: 'https://s3.example/o/1.jpg',
  categoryId: 7, scenes: ['general'], labelStatus: 'verified', foodState: null, description: '', tags: ['南瓜'],
  width: 800, height: 800, payloadVersion: 1, createdAt: null, created: true, ...fields,
})
const result = (fields: Partial<IndexUrlResult> = {}): IndexUrlResult => ({
  image: image(), source: { url: 'https://p3.example/pumpkin', index: 0, mediaType: 'image/webp', converted: true }, attempts: [], traceId: 't', ...fields,
})

describe('which results can be stored, from which addresses', () => {
  it('tries the original first, then the thumbnails from large to small', () => {
    expect(importUrls(globalResult())).toEqual(['https://p3.example/pumpkin', size(896), size(448), size(224), size(112)])
  })

  it('stores 现网 results (and 业务搜图\'s Global fallback) but not library hits, 菜谱识别 or results without an address', () => {
    expect(isImportableResult(globalResult())).toBe(true)
    expect(isImportableResult(card({ source: 'global' }))).toBe(true)
    expect(isImportableResult(card({ source: 'self' }))).toBe(false)
    expect(isImportableResult(card({ source: 'recipe' }))).toBe(false)
    expect(isImportableResult(card({ imageUrl: 'javascript:alert(1)', thumbnailUrl: null, alternateUrls: [] }))).toBe(false)
  })

  it('leaves out what is stored already', () => {
    const items = [card({ id: 'image-1' }), card({ id: 'image-2' }), card({ id: 'image-3', source: 'self' })]
    const imports = new Map<string, ResultImport>([['image-1', { status: 'stored', notes: [], reasons: [] }], ['image-2', { status: 'failed', notes: [], reasons: [] }]])
    expect(importableResults(items, imports).map(item => item.id)).toEqual(['image-2'])
    expect(importCounts(['image-1', 'image-2', 'image-4'], imports)).toEqual({ pending: 1, running: 0, stored: 1, failed: 1 })
  })

  it('names the original 原图 and the rest 缩略图 n, largest first', () => {
    const item = globalResult()
    expect([...addressLabels(item, importUrls(item)).values()]).toEqual(['原图', '缩略图 1', '缩略图 2', '缩略图 3', '缩略图 4'])
  })

  it('starts an annotation as 外部图搜, verified for one result looked at, auto for a batch', () => {
    expect(importAnnotation(true)).toMatchObject({ categoryId: null, labelStatus: 'verified', sourceType: 'external', license: 'unknown', tags: [] })
    expect(importAnnotation(false).labelStatus).toBe('auto')
  })
})

describe('what storing a result came to', () => {
  it('the original: nothing more to say', () => {
    const item = globalResult()
    expect(storedImport(item, importUrls(item), result())).toEqual({
      status: 'stored', image: image(), from: 'original', converted: true, created: true, notes: [], reasons: [],
    })
  })

  it('a thumbnail: says why the original was not used and what size was stored', () => {
    const item = globalResult()
    const record = storedImport(item, importUrls(item), result({
      image: image({ width: 448, height: 448 }),
      source: { url: size(448), index: 2, mediaType: 'image/jpeg', converted: false },
      attempts: [
        { url: 'https://p3.example/pumpkin', error: 'DOWNLOAD_FAILED', detail: 'Image download failed (upstream HTTP 403).' },
        { url: size(896), error: 'DOWNLOAD_TIMEOUT', detail: 'The image download timed out.' },
      ],
    }))
    expect(record).toMatchObject({ from: 'thumbnail', converted: false })
    expect(record.notes).toEqual(['原图没有取到（源站返回 HTTP 403），用缩略图入库（448 × 448）。'])
  })

  it('a result without an original, and an image the library had already', () => {
    const item = card({ imageUrl: null })
    const record = storedImport(item, importUrls(item), result({
      image: image({ created: false }), source: { url: size(896), index: 0, mediaType: 'image/jpeg', converted: false },
    }))
    expect(record.from).toBe('thumbnail')
    expect(record.created).toBe(false)
    expect(record.notes).toEqual([
      '这条结果没有原图地址，用缩略图入库（800 × 800）。',
      '相同图片已在图库中，沿用原有标注，本次填写的内容没有写入；需要修改请点「编辑标注」。',
    ])
  })

  it('nothing could be fetched: each address and why, in words', () => {
    const item = globalResult()
    const cause = new ApiError('入库失败（HTTP 502 · INDEX_SOURCE_UNAVAILABLE）：…', {
      status: 502, code: 'INDEX_SOURCE_UNAVAILABLE', errors: [
        { url: 'https://p3.example/pumpkin', error: 'DOWNLOAD_FAILED', detail: 'Image download failed (upstream HTTP 404).' },
        { url: size(896), error: 'FILE_TOO_LARGE', detail: 'Image exceeds the 15 MB download limit.' },
        { url: size(448), error: 'UNSUPPORTED_MEDIA_TYPE', detail: 'The remote file is not a valid supported image.' },
        { url: size(224), error: 'DOWNLOAD_TIMEOUT', detail: 'not tried: the download time of this request ran out' },
      ],
    })
    expect(failedImport(item, importUrls(item), cause)).toEqual({
      status: 'failed',
      error: '原图和各尺寸缩略图都没有取到，源站可能限制下载或图片已失效。',
      reasons: ['原图：源站返回 HTTP 404', '缩略图 1：超过 15 MB', '缩略图 2：不是图片', '缩略图 3：没有尝试（下载时间已用完）'],
      notes: [],
    })
  })

  it('other failures: the server\'s message with its trace id, or the timeout', () => {
    const item = globalResult()
    const cause = new ApiError('入库失败（HTTP 422 · INDEX_UNKNOWN_SCENE）：unknown scene', { status: 422, code: 'INDEX_UNKNOWN_SCENE', traceId: 't-9' })
    expect(failedImport(item, importUrls(item), cause).error).toBe('入库失败（HTTP 422 · INDEX_UNKNOWN_SCENE）：unknown scene · trace_id=t-9')
    expect(failedImport(item, importUrls(item), new DOMException('Aborted', 'AbortError'), true).error).toContain('超过 120 秒')
  })

  it('reasons in words, falling back to what the server said', () => {
    expect(reasonText({ error: 'DOWNLOAD_FAILED', detail: 'Could not download the remote image.' })).toBe('源站没有返回图片')
    expect(reasonText({ error: 'FORBIDDEN_HOST', detail: 'Only public image hosts are allowed.' })).toBe('不是公网地址，不允许下载')
    expect(reasonText({ error: 'SOMETHING_NEW', detail: 'what happened' })).toBe('what happened')
    expect(reasonText({ error: null, detail: null })).toBe('原因未知')
  })
})

describe('importResult: POST /api/index/url, then the scene choices', () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
  const scene = (id: number, code: string, includeAll: boolean, rules: Scene['rules'] = []): Scene => ({
    id, code, name: code, description: null, includeAll, outputsHeating: false, isActive: true, createdAt: null, memberCount: 0, labels: [], rules,
  })
  const SCENES = [scene(1, 'general', true), scene(2, 'oven', false)]
  const indexed = (created: boolean) => json({
    ok: true, trace_id: 't', failed: [],
    indexed: [{ id: image().id, filename: 'x', original_url: 'https://s3.example/o/1.jpg', thumb_url: 'https://s3.example/t/1.webp',
      category_id: null, scenes: ['general', 'oven'], label_status: 'unlabeled', food_state: null, description: '', tags: [], width: 800, height: 800,
      payload_version: 1, created_at: null, created }],
    source: { url: 'https://p3.example/pumpkin', index: 0, media_type: 'image/jpeg', converted: false }, attempts: [],
  })
  const context = (signal = new AbortController().signal) => ({
    baseUrl: '', tree: null, scenes: SCENES, signal,
    // 一体机 against the rules: the server's result has it, the person took it out
    annotation: { ...importAnnotation(true), sceneOverrides: { oven: 'exclude' as const } },
  })

  afterEach(() => vi.unstubAllGlobals())

  it('writes the scene choices that differ from the server\'s result once the image is stored', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(indexed(true))
      .mockResolvedValueOnce(json({ ok: true, image_id: image().id, payload_version: 2, scenes: ['general'], memberships: [], vector_sync: 'pushed', sync_required: false }))
    vi.stubGlobal('fetch', fetchMock)
    const record = await importResult(globalResult(), context())
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
      ['/api/index/url', 'POST'], [`/api/images/${image().id}/scene-memberships/2`, 'PUT'],
    ])
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({ is_member: false })
    expect(record).toMatchObject({ status: 'stored', from: 'original', notes: [], image: { scenes: ['general'] } })
  })

  it('leaves an image the library had already as it is', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(indexed(false))
    vi.stubGlobal('fetch', fetchMock)
    const record = await importResult(globalResult(), context())
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(record).toMatchObject({ status: 'stored', created: false })
  })

  it('a failure is a failed record; giving the request up rejects with ImportCancelled', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json({ ok: false, error: 'INDEX_UNKNOWN_SCENE', detail: 'unknown scene', trace_id: 't-2' }, 422)))
    expect(await importResult(globalResult(), context())).toMatchObject({ status: 'failed', error: expect.stringContaining('INDEX_UNKNOWN_SCENE') })

    const controller = new AbortController()
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    })))
    const pending = importResult(globalResult(), context(controller.signal))
    controller.abort()
    await expect(pending).rejects.toBeInstanceOf(ImportCancelled)
    await expect(importResult(globalResult(), context(controller.signal))).rejects.toBeInstanceOf(ImportCancelled)  // given up before it started
  })
})

describe('the stored image afterwards', () => {
  it('opens in the gallery editor and follows what is saved there', () => {
    const record = storedImport(globalResult(), importUrls(globalResult()), result())
    expect(storedLibraryItem(record)).toMatchObject({ id: image().id, imageUrl: 'https://s3.example/t/1.webp', categoryId: 7, tags: ['南瓜'], sceneMemberships: [{ code: 'general' }] })
    expect(storedLibraryItem({ status: 'failed', notes: [], reasons: [] })).toBeNull()
    expect(storedLibraryItem(undefined)).toBeNull()
    const saved = withStoredImage(record, { id: image().id, categoryId: 9, tags: ['老南瓜'] })
    expect(saved.image).toMatchObject({ categoryId: 9, tags: ['老南瓜'], originalUrl: 'https://s3.example/o/1.jpg' })
    expect(record.image?.categoryId).toBe(7)  // records are not changed in place
  })
})
