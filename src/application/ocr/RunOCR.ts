import type { OCRService } from '../interfaces/services/OCRService.ts';
import type { OCRRepository } from '../interfaces/repositories/OCRRepository.ts';
import type { PageRepository } from '../interfaces/repositories/PageRepository.ts';
import type { Page } from '../../domain/page/Page.ts';
import type { ImageAsset } from '../../domain/image/image.types.ts';
import { OCRResult } from '../../domain/ocr/OCRResult.ts';
import { ProcessingStatus } from '../../domain/page/page.types.ts';
import { OCRStatus } from '../../domain/ocr/ocr.types.ts';

export interface RunOCRInput {
  page?: Page;
  /** Legacy alias for `page`. */
  capture?: Page;
  image: ImageAsset;
}

export class RunOCR {
  private readonly ocrService: OCRService;
  private readonly ocrRepository: OCRRepository;
  private readonly pageRepository?: PageRepository;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly inFlightJobs = new Map<string, Promise<OCRResult>>();

  constructor(
    ocrService: OCRService,
    ocrRepository: OCRRepository,
    pageRepository?: PageRepository
  ) {
    this.ocrService = ocrService;
    this.ocrRepository = ocrRepository;
    this.pageRepository = pageRepository;
  }

  public async execute(input: RunOCRInput): Promise<OCRResult> {
    const targetPage = (input.page || input.capture) as Page;
    if (!targetPage) {
      throw new Error('[RunOCR] Either page or capture must be provided in input');
    }
    const jobKey = `${targetPage.id}:${input.image.id}`;
    const existingJob = this.inFlightJobs.get(jobKey);
    if (existingJob) {
      return existingJob;
    }

    const cleanup = () => {
      this.inFlightJobs.delete(jobKey);
    };

    const jobPromise = new Promise<OCRResult>((resolve, reject) => {
      this.queue = this.queue
        .then(async () => {
          try {
            const result = await this.executeInternal(input);
            resolve(result);
          } catch (err) {
            reject(err);
          } finally {
            cleanup();
          }
        })
        .catch(() => {
          cleanup();
        });
    });

    this.inFlightJobs.set(jobKey, jobPromise);
    return jobPromise;
  }

  /**
   * True while the stored page still exists and still shows `imageId`.
   * Jobs run serially, so by the time one runs (or finishes) the page may have
   * been edited or deleted; such a job must not write anything.
   */
  private async isCurrent(pageId: Page['id'], imageId: ImageAsset['id']): Promise<boolean> {
    if (!this.pageRepository) return true;
    const fresh = await this.pageRepository.findById(pageId);
    if (!fresh) return false;
    const effectiveId = fresh.effectiveRenderedImageId ?? fresh.renderedImageId ?? fresh.imageId;
    return !effectiveId || effectiveId === imageId;
  }

  /**
   * Updates the status on the freshly read page (never on the job's input snapshot,
   * which would revert edits made since the job was queued). Skips superseded pages.
   */
  private async saveStatusIfCurrent(
    pageId: Page['id'],
    imageId: ImageAsset['id'],
    status: ProcessingStatus,
    errorDetails?: string
  ): Promise<void> {
    if (!this.pageRepository) return;
    const fresh = await this.pageRepository.findById(pageId);
    if (!fresh) return;
    const effectiveId = fresh.effectiveRenderedImageId ?? fresh.renderedImageId ?? fresh.imageId;
    if (effectiveId && effectiveId !== imageId) return;
    await this.pageRepository.save(fresh.updateStatus(status, errorDetails));
  }

  private async executeInternal(input: RunOCRInput): Promise<OCRResult> {
    const pageId = ((input.page || input.capture) as Page).id;
    const processedImageId = input.image.id;

    // 1. Transition Page.status to PROCESSING
    try {
      await this.saveStatusIfCurrent(pageId, processedImageId, ProcessingStatus.PROCESSING);
    } catch (e) {
      console.warn('[RunOCR] Failed to update page status to PROCESSING:', e);
    }

    try {
      // 2. Perform OCR text recognition
      const serviceResult = await this.ocrService.process(input.image);

      const ocrResult = new OCRResult({
        captureId: pageId,
        status: serviceResult.status,
        fullText: serviceResult.fullText,
        words: serviceResult.words,
        imageWidth: serviceResult.imageWidth,
        imageHeight: serviceResult.imageHeight,
        errorDetails: serviceResult.errorDetails,
        processedImageId,
      });

      // Freshness check at persistence time: the page may have been edited or deleted
      // while OCR was in flight. Return the result tagged with processedImageId so callers
      // know it finished for that image, but persist nothing.
      if (!(await this.isCurrent(pageId, processedImageId))) {
        console.warn(
          `[RunOCR] Discarding outdated OCR result for page ${pageId}: image ${processedImageId} is no longer current`
        );
        return ocrResult;
      }

      // 3. Save OCRResult in OCRRepository
      await this.ocrRepository.save(ocrResult);

      // 4. Transition Page.status to COMPLETED or FAILED based on OCR result
      const finalStatus = serviceResult.status === OCRStatus.COMPLETED
        ? ProcessingStatus.COMPLETED
        : ProcessingStatus.FAILED;
      await this.saveStatusIfCurrent(pageId, processedImageId, finalStatus, serviceResult.errorDetails);

      return ocrResult;
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);

      // A failure for a superseded or deleted page must not overwrite newer state.
      let current = true;
      try {
        current = await this.isCurrent(pageId, processedImageId);
      } catch {
        // If the page cannot be read, fall through and record the failure.
      }
      if (!current) {
        console.warn(`[RunOCR] Discarding failed OCR for superseded page ${pageId}`);
        throw err;
      }

      // 5. On failure: transition Page.status to FAILED
      try {
        await this.saveStatusIfCurrent(pageId, processedImageId, ProcessingStatus.FAILED, errorMsg);
      } catch (e) {
        console.warn('[RunOCR] Failed to update page status to FAILED:', e);
      }

      // 6. Save a failed OCRResult in OCRRepository for consistency
      try {
        const failedOcrResult = new OCRResult({
          captureId: pageId,
          status: OCRStatus.FAILED,
          fullText: '',
          words: [],
          imageWidth: input.image.width,
          imageHeight: input.image.height,
          errorDetails: errorMsg,
          processedImageId,
        });
        await this.ocrRepository.save(failedOcrResult);
      } catch (e) {
        console.warn('[RunOCR] Failed to save fallback failed OCRResult:', e);
      }

      throw err;
    }
  }
}
