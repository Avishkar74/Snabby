import { describe, it, expect } from 'vitest';
import type { SessionId } from '../../../src/domain/common/ids.ts';

// Minimal in-memory IndexedDB: enough for IndexedDBSessionRepository.delete.
const stores = new Map<string, Map<string, Record<string, unknown>>>(
  ['sessions', 'captures', 'images', 'ocrResults'].map((n) => [n, new Map()]),
);

const fireLater = (target: { onsuccess?: () => void }) => setTimeout(() => target.onsuccess?.(), 0);

(globalThis as unknown as { indexedDB: unknown }).indexedDB = {
  open: () => {
    const request: { result: unknown; onsuccess?: () => void } = {
      result: {
        objectStoreNames: { contains: () => true },
        close: () => {},
        transaction: () => {
          const tx: { oncomplete?: () => void; objectStore: (n: string) => unknown } = {
            objectStore: (name: string) => {
              const data = stores.get(name)!;
              return {
                delete: (key: string) => {
                  data.delete(key);
                  setTimeout(() => tx.oncomplete?.(), 0);
                },
                index: () => ({
                  getAll: (sessionId: string) => {
                    const req = { result: [...data.values()].filter((r) => r.sessionId === sessionId) };
                    fireLater(req);
                    return req;
                  },
                }),
              };
            },
          };
          return tx;
        },
      },
    };
    fireLater(request);
    return request;
  },
};

describe('IndexedDBSessionRepository.delete', () => {
  it('also deletes images inserted through the page editor', async () => {
    const { sessionRepository } = await import(
      '../../../src/infrastructure/indexeddb/repositories/IndexedDBSessionRepository.ts'
    );
    const annotations = JSON.stringify([
      { type: 'image', fileId: 'img_p1' }, // the page's own background image reference
      { type: 'image', fileId: 'inserted-1' },
      { type: 'rectangle' },
    ]);
    stores.get('sessions')!.set('s1', { id: 's1' });
    stores.get('captures')!.set('p1', {
      id: 'p1', sessionId: 's1', imageId: 'base', renderedImageId: 'rendered', annotationData: annotations,
    });
    for (const id of ['base', 'rendered', 'inserted-1', 'unrelated']) stores.get('images')!.set(id, { id });

    await sessionRepository.delete('s1' as SessionId);

    expect([...stores.get('images')!.keys()]).toEqual(['unrelated']);
    expect(stores.get('captures')!.size).toBe(0);
    expect(stores.get('sessions')!.size).toBe(0);
  });
});
