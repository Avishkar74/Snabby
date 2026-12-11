import { describe, it, expect } from 'vitest';
import { RunOCR } from '../../src/application/ocr/RunOCR.ts';
import { Page } from '../../src/domain/page/Page.ts';
import { PageType, ProcessingStatus } from '../../src/domain/page/page.types.ts';
import { OCRResult } from '../../src/domain/ocr/OCRResult.ts';
import { OCRStatus } from '../../src/domain/ocr/ocr.types.ts';
import type { ImageAsset } from '../../src/domain/image/image.types.ts';
import type { ImageId, PageId, SessionId } from '../../src/domain/common/ids.ts';
import type { Timestamp } from '../../src/domain/common/timestamps.ts';

const pageId = 'page-1' as PageId;

const pageVersion = (rendered: string, annotation: string) =>
  new Page({
    id: pageId,
    sessionId: 's1' as SessionId,
    type: PageType.SCREENSHOT,
    imageId: 'base' as ImageId,
    renderedImageId: rendered as ImageId,
    order: 0,
    createdAt: Date.now() as Timestamp,
    status: ProcessingStatus.COMPLETED,
    annotationData: annotation,
    version: 1,
  });

const image = (id: string): ImageAsset => ({
  id: id as ImageId,
  data: new Blob(['x'], { type: 'image/png' }),
  width: 100,
  height: 50,
  mimeType: 'image/png',
  createdAt: Date.now(),
});

class Repo<T extends { id?: string; captureId?: string }> {
  items = new Map<string, T>();
  async findById(id: string) { return this.items.get(id) ?? null; }
  async findByCaptureId(id: string) { return this.items.get(id) ?? null; }
  async save(item: T) { this.items.set((item.id ?? item.captureId)!, item); }
}

/** OCR service whose calls block until `release()` is called. */
class GatedOCR {
  private gate!: () => void;
  private opened = new Promise<void>((r) => { this.gate = r; });
  release() { this.gate(); }
  async process(img: ImageAsset) {
    await this.opened;
    return new OCRResult({
      captureId: pageId, status: OCRStatus.COMPLETED, fullText: img.id, words: [],
      imageWidth: 100, imageHeight: 50, processedImageId: img.id,
    });
  }
}

describe('RunOCR with stale page snapshots', () => {
  it('never reverts a page edited after the job was queued', async () => {
    const pages = new Repo<Page>();
    const ocr = new Repo<OCRResult>();
    const service = new GatedOCR();
    const runOCR = new RunOCR(service as never, ocr as never, pages as never);

    const v1 = pageVersion('r1', 'v1');
    const v2 = pageVersion('r2', 'v2');
    await pages.save(v1);
    const job1 = runOCR.execute({ page: v1, image: image('r1') });
    await pages.save(v2);
    const job2 = runOCR.execute({ page: v2, image: image('r2') }); // queued behind job1
    await pages.save(pageVersion('r3', 'v3')); // user edits again before job2 starts

    service.release();
    await Promise.all([job1, job2]);

    const stored = await pages.findById(pageId);
    expect(stored?.renderedImageId).toBe('r3');
    expect(stored?.annotationData).toBe('v3');
    expect(ocr.items.size).toBe(0); // neither job's image is current
  });

  it('does not resurrect a page deleted while its OCR was running', async () => {
    const pages = new Repo<Page>();
    const ocr = new Repo<OCRResult>();
    const service = new GatedOCR();
    const runOCR = new RunOCR(service as never, ocr as never, pages as never);

    const v1 = pageVersion('r1', 'v1');
    await pages.save(v1);
    const job = runOCR.execute({ page: v1, image: image('r1') });
    await new Promise((r) => setTimeout(r, 0)); // let the job start
    pages.items.delete(pageId);

    service.release();
    await job;

    expect(pages.items.has(pageId)).toBe(false);
    expect(ocr.items.size).toBe(0);
  });

  it('records OCR and status for the current image', async () => {
    const pages = new Repo<Page>();
    const ocr = new Repo<OCRResult>();
    const service = new GatedOCR();
    const runOCR = new RunOCR(service as never, ocr as never, pages as never);

    const v1 = pageVersion('r1', 'v1');
    await pages.save(v1);
    service.release();
    await runOCR.execute({ page: v1, image: image('r1') });

    expect((await ocr.findByCaptureId(pageId))?.processedImageId).toBe('r1');
    expect((await pages.findById(pageId))?.status).toBe(ProcessingStatus.COMPLETED);
  });
});
