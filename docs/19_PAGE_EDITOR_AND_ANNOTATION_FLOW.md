# 19 — Page Editor & Annotation Flow

## 1. Purpose

This document provides a comprehensive architectural and low-level specification for Snabby's **Page Editor and Annotation System**.

It covers the complete user interaction lifecycle, component architecture, data models, Excalidraw canvas integration, bounded image compositing pipeline, IndexedDB persistence, messaging contracts, and integration with side panel previews and PDF generation.

---

## 2. System Overview & Architecture

Snabby allows users to annotate captured page screenshots before generating a PDF. Annotation is performed using an integrated **Excalidraw** vector editing canvas rendered within a full-screen modal overlay inside Snabby's Shadow DOM context.

```text
User clicks Edit on Page Card
        │
        ▼
App.tsx (editingPageId state set)
        │
        ▼
PageEditor Component Mounts (Shadow DOM)
        │
        ├── Request image & existing scene data ──► Service Worker ──► GetPageEditorImage
        │                                                                   │
        │◄── Return raw dataUrl & annotationData ───────────────────────────┘
        │
        ▼
Excalidraw Scene Initialized (useMemo initialData)
        │
        ├── Background: Raw screenshot locked at (0, 0)
        └── Foreground: Restored user vector elements
        │
        ▼
User Draws / Edits Canvas (Debounced onChange)
        │
        ▼
flushPendingSave Execution
        │
        ├── 1. Serialize user elements (excluding screenshot background) ──────► Page.annotationData
        │
        ├── 2. Render bounded composited image ────────────────────────────────► renderBoundedPageImage
        │      • Export Excalidraw elements & added images (exportWithDarkMode: true)
        │      • Composite on top of raw screenshot (width × height bounds)
        │      • Crop anything drawn outside screenshot bounds
        │
        └── 3. Send SAVE_PAGE_ANNOTATIONS message (with files map) ──────────► Service Worker
                                                                                    │
                                                                                    ▼
                                                                           SavePageAnnotations
                                                                                    │
                                                                                    ├── Persist annotationData
                                                                                    ├── Store new composited ImageAsset
                                                                                    ├── Persist added local image files
                                                                                    ├── Delete old renderedImageId
                                                                                    ├── Update Page.renderedImageId
                                                                                    ├── Broadcast SESSION_UPDATED
                                                                                    └── Return success immediately (non-blocking)
        │                                                                           │
        ▼                                                                           ▼
UI Closes Editor / Updates Previews                                        Async Background OCR (RunOCR)
        │                                                                           │
        │                                                                           ├── OCR on exact composited image
        │                                                                           ├── Single-flight deduplication
        │                                                                           ├── Persistence-time freshness check
        │                                                                           ├── Persist OCRResult (processedImageId)
        │                                                                           └── Broadcast OCR_COMPLETED
        ▼                                                                           │
Preview Refreshes Selectable Overlay ◄──────────────────────────────────────────────┘
        │
        ▼
PDF Generation ──► PdfLibPDFService loads page.effectiveRenderedImageId (Fresh OCR text layer only)
```

---

## 3. Key Design Decisions

### 3.1 Dual Representation Model
Snabby maintains a strict separation between **editable scene data** and **rendered visual output**:

- **`Page.annotationData`**: Contains the serialized Excalidraw JSON elements array. This represents the *source of truth for editing* and enables full non-destructive re-editing at any future time.
- **`Page.renderedImageId`**: Points to a persisted `ImageAsset` representing the *flattened, bounded PNG composite* (`original screenshot + visible drawings`). This represents the *source of truth for visual display* (previews, lightboxes, PDF pages).

### 3.2 Infinite Live Canvas + Bounded Render Output
Rather than attempting to fork Excalidraw or forcibly clamp live canvas panning/zooming (which degrades user experience), Snabby adopts an **infinite live editing canvas** paired with **bounded output compositing**:
- During editing, users enjoy standard Excalidraw canvas mechanics (pan, zoom, draw freely).
- The screenshot acts as the logical page background placed at coordinate `(0, 0)`.
- During saving, `renderBoundedPageImage` strictly clips all annotations to the rectangle `(0, 0) -> (originalWidth, originalHeight)`. Any elements or strokes drawn outside these boundaries are automatically cropped out of the rendered preview and PDF.

### 3.3 Transparent Image Resolution Fallback
The `Page` domain model provides a dynamic getter:
```typescript
public get effectiveRenderedImageId(): ImageId {
  return (this.renderedImageId ?? this.imageId) as ImageId;
}
```
All consumer subsystems (side panel thumbnails, lightbox previews, PDF generation) query `page.effectiveRenderedImageId`. If the page has been annotated, `renderedImageId` is returned; otherwise, `imageId` (the raw screenshot or blank base image) is returned. This allows the entire application to transparently display the latest page state without needing Excalidraw scene parsing logic.

### 3.4 Custom Blank Page Base Asset Foundation
For custom pages (`PageType.CUSTOM`), Snabby generates a **blank white A4 canvas PNG Blob** (`1240 × 1754`) upon page creation (`CreateCustomPage`).
- **Initial State**: `Page.imageId` is set to the blank base `ImageAsset` ID, while `Page.renderedImageId` is `undefined`.
- **Pre-Editing**: `effectiveRenderedImageId` returns `imageId` (rendering a clean blank white A4 page across thumbnails, lightboxes, and PDFs).
- **Page Editor**: `GetPageEditorImage` loads `page.imageId` (the blank white PNG), establishing a 1240 × 1754 canvas background for vector drawing.
- **Post-Editing**: `SavePageAnnotations` saves the composited image as `renderedImageId`. `effectiveRenderedImageId` now returns `renderedImageId`.
- **Re-Editing**: Reopening the editor loads `page.imageId` (the original blank base asset) and restores `annotationData` vector drawings, maintaining 100% non-destructive re-editing parity with screenshot pages.

### 3.5 Dark Mode Export Consistency
Excalidraw dynamically applies color inversion when running under a dark theme (`theme="dark"`). To ensure that strokes drawn in dark mode maintain their exact visual color when flattened into the side panel preview and PDF, `renderBoundedPageImage` explicitly configures Excalidraw's canvas exporter with:
```typescript
appState: {
  exportBackground: false,
  viewBackgroundColor: 'transparent',
  exportWithDarkMode: true,
  theme: 'dark'
}
```
This guarantees 100% visual color parity between the live editor canvas and the rendered image.

---

## 4. Component Architecture & Lifecycle

### 4.1 Component Hierarchy
```text
App (Root)
├── ActiveSessionView
│   └── CaptureCard (Triggers onEditCapture(pageId))
└── PageEditor (Controlled by editingPageId state)
    └── Excalidraw (Lazy-loaded inside Shadow DOM)
```

### 4.2 Modal Rendering & Backdrop Containment
`PageEditor` renders inside Snabby's Shadow DOM context (`wsn-react-root`) as a full-screen fixed modal overlay (`zIndex: 2147483647`).

To prevent accidental unmounting or modal dismissal during drawing:
- **`App.tsx` Backdrop Guard**: The side panel backdrop (`.wsn-backdrop`) is conditionally rendered only when `panelOpen && !editingPageId`. This prevents clicks during editing from reaching the side panel backdrop and closing the extension UI.
- **Overlay Target Verification**: `PageEditor` uses an `overlayRef` and `mouseDownTargetRef`. The modal closes via overlay click **only** if both `onMouseDown` and `onMouseUp` events land directly on the dark blurred backdrop wrapper (`overlayRef.current`).
- **Event Propagation Suppression**: `onMouseDown`, `onMouseUp`, `onClick`, `onPointerDown`, and `onPointerUp` events on the overlay wrapper execute `e.stopPropagation()` to isolate all editor interactions from the host webpage.

---

## 5. End-to-End Data Flow

### Step 1: Editor Opening & Image Fetch
1. User clicks **Edit** on a `CaptureCard` in `ActiveSessionView`.
2. `App.tsx` sets `editingPageId = pageId`.
3. `<PageEditor pageId={editingPageId} onClose={...} />` mounts.
4. `PageEditor` sends message `GET_PAGE_EDITOR_IMAGE` with `{ pageId }` over `ChromeMessageBus`.
5. Service Worker handles `GET_PAGE_EDITOR_IMAGE`:
   - `GetPageEditorImage` use case fetches `Page` from `PageRepository`.
   - `GetPageEditorImage` retrieves `imageId` (`page.imageId ?? page.effectiveRenderedImageId`). Note: the background image is ALWAYS the original raw screenshot (`page.imageId`), ensuring vector annotations are drawn over clean base pixels.
   - `ImageRepository` loads the raw `ImageAsset`.
   - Service worker converts binary Blob data to a base64 Data URL.
   - Response returned to `PageEditor`: `{ pageId, imageId, dataUrl, width, height, mimeType, annotationData }`.

### Step 2: Excalidraw Scene Initialization
1. `PageEditor` constructs `initialData` synchronously via `useMemo`:
   ```typescript
   const fileId = `img_${imageData.pageId}` as FileId;
   const fileData = { id: fileId, dataURL: imageData.dataUrl, mimeType: imageData.mimeType, created: Date.now() };
   
   const screenshotElements = convertToExcalidrawElements([
     {
       type: 'image',
       id: `image_${imageData.pageId}` as any,
       x: 0, y: 0,
       width: imageData.width, height: imageData.height,
       fileId, status: 'saved', locked: true,
     }
   ]);

   const userElements = imageData.annotationData ? JSON.parse(imageData.annotationData) : [];
   ```
2. Excalidraw mounts using `initialData`, seeding `elements` with `[...screenshotElements, ...userElements]` and `files` with `{ [fileId]: fileData }`.
3. `handleExcalidrawAPI` callback invokes `api.scrollToContent()` to center and fit the screenshot within the viewport automatically.

### Step 3: Drawing & Debounced Persistence
1. As the user draws, Excalidraw's `onChange` callback fires.
2. `PageEditor` filters out the locked background image (`el.type !== 'image' && !el.isDeleted`).
3. User elements are serialized: `annotationData = userElements.length > 0 ? JSON.stringify(userElements) : null`.
4. If `annotationData` differs from `lastSavedAnnotationDataRef`, a 500ms debounce timer (`saveTimeoutRef`) is set.
5. On timer expiration (or on modal close/unmount via `flushPendingSave`):
   - `renderBoundedPageImage` composites the vector elements onto the screenshot.
   - Message `SAVE_PAGE_ANNOTATIONS` is dispatched to the Service Worker containing `{ pageId, annotationData, renderedImageData }`.

### Step 4: Bounded Compositing (`renderBoundedPageImage`)
1. Parses `annotationData` vector elements.
2. Exports user vector elements to a transparent canvas using Excalidraw's `exportToCanvas`:
   - `exportBackground: false`, `viewBackgroundColor: 'transparent'`.
   - `exportWithDarkMode: true`, `theme: 'dark'`.
3. Calculates element bounding box origin (`minX`, `minY`).
4. Creates an HTML5 `<canvas>` sized exactly to `originalWidth × originalHeight`.
5. Draws the raw screenshot at `(0, 0)`.
6. Draws the exported Excalidraw canvas at offset `(minX - EXCALIDRAW_EXPORT_PADDING, minY - EXCALIDRAW_EXPORT_PADDING)`. (Excalidraw applies a default 10px export padding).
7. Exports the final canvas as a high-quality JPEG/PNG base64 Data URL (`toDataURL(mimeType, 0.92)`).

### Step 5: Service Worker Persistence & Non-Blocking OCR (`SavePageAnnotations`)
1. Service worker receives `SAVE_PAGE_ANNOTATIONS` with `pageId`, `annotationData`, `renderedImageData`, and `files`.
2. Converts `renderedImageData` base64 string to a binary `Blob`.
3. Creates a new `ImageAsset` with a freshly generated `ImageId` (`createImageId()`), inheriting dimensions from the original screenshot asset.
4. Saves new `ImageAsset` to IndexedDB `images` store via `ImageRepository.save()`.
5. If an old `renderedImageId` exists (and is not equal to `page.imageId`), deletes the previous rendered `ImageAsset` from IndexedDB via `ImageRepository.delete()`.
6. Persists any added local image files to `ImageRepository`.
7. Updates `Page` entity via `page.updateAnnotations(annotationData, newImageId)` (incrementing `version`).
8. Saves updated `Page` to IndexedDB `pages` store via `PageRepository.save()`.
9. Broadcasts `SESSION_UPDATED` event to all UI contexts.
10. **Returns `{ success: true }` immediately** to the editor UI (non-blocking save).
11. Schedules asynchronous background OCR on the exact composited `ImageAsset`: `runOCR.execute({ page, image: compositedImageAsset })`.

---

## 6. Detailed File Responsibilities

| File | Subsystem | Responsibility |
| ---- | --------- | -------------- |
| `src/features/page-editor/components/PageEditor.tsx` | UI Feature | Main React modal component. Manages Excalidraw mounting, `initialData` memoization, scene fit, debounced auto-save, ESC shortcut, and overlay backdrop containment. |
| `src/features/page-editor/utils/renderBoundedPageImage.ts` | UI Utility | Bounded canvas compositing pipeline. Exports Excalidraw elements & added images, offsets padding, draws raw screenshot background, and crops output to original dimensions. |
| `src/features/page-editor/types/pageEditor.types.ts` | UI Types | Type definitions for `PageEditorProps`. |
| `src/features/page-editor/index.ts` | UI Module | Barrel export for `PageEditor` component. |
| `src/application/page/GetPageEditorImage.ts` | Application Use Case | Fetches `Page`, raw screenshot `ImageAsset`, and editor files for initializing the editor. |
| `src/application/page/SavePageAnnotations.ts` | Application Use Case | Handles saving annotation JSON and local editor files, persisting new rendered `ImageAsset`, cleaning up old rendered images, and updating the `Page` entity. |
| `src/domain/page/Page.ts` | Domain Model | Encapsulates page state (`annotationData`, `renderedImageId`), rules for page types, and `effectiveRenderedImageId` resolution getter. |

---

## 8. Version-Aware OCR & Concurrency Architecture

Snabby enforces a strict **version-aware OCR lifecycle** ensuring that OCR always corresponds to the latest visual state of the page, with complete protection against race conditions and redundant execution:

1. **Final Rendered Image as the OCR Source**:
   - OCR is associated with the exact image currently represented by `page.effectiveRenderedImageId`.
   - For edited pages, `renderBoundedPageImage` generates a single flattened visual image containing:
     $$\text{Original Screenshot} + \text{Vector Drawings} + \text{Canvas Text} + \text{Added Local Images}$$
   - Background OCR runs on this exact composited `ImageAsset`.
   - **Text Inside Added Images**: Any text contained within uploaded local images (diagrams, labels, screenshots) is OCR'd and becomes selectable because OCR processes the composited image, not just the original screenshot or vector text nodes.

2. **Strict Freshness Invariant**:
   - OCR data is valid **only** when:
     $$\text{ocrResult.processedImageId} === \text{page.effectiveRenderedImageId}$$
   - Stale OCR (where `processedImageId` does not match the active rendered image) is strictly barred from:
     - Rendering selectable OCR overlays in Lightbox Preview.
     - Generating searchable PDF text layers in `PdfLibPDFService`.
     - Fulfilling OCR completion status checks in `CHECK_OCR_STATUS` and thumbnail status in `GET_ALL_THUMBNAILS`.

3. **Non-Blocking Save Lifecycle**:
   - The user does **not wait for OCR** before an annotation edit save succeeds.
   - `SAVE_PAGE_ANNOTATIONS` commits the new image asset, updates the page, broadcasts `SESSION_UPDATED`, and returns success immediately.
   - OCR continues asynchronously in the background.

4. **Preview Behavior During OCR**:
   - When preview opens for an edited page, it checks if fresh OCR exists (`processedImageId === activeRenderedImageId`).
   - If OCR is pending or stale, the preview displays the updated image normally with no overlay. Stale OCR coordinates never appear over the new image.
   - When background OCR finishes, the Service Worker broadcasts `OCR_COMPLETED`.
   - The preview receives the event, refreshes its OCR data via `GET_PAGE_OCR`, and mounts the fresh selectable overlay seamlessly.

5. **Non-Blocking Auto-Healing (`GET_PAGE_OCR`)**:
   - If `GET_PAGE_OCR` is called and OCR is missing or stale, the Service Worker triggers or reuses background OCR via single-flight deduplication.
   - It returns `{ success: true, data: { ocrResult: null, currentRenderedImageId } }` immediately without blocking the preview.

6. **Concurrency & Race-Condition Guarantees (`RunOCR`)**:
   - **Single-Flight Deduplication**: `RunOCR` tracks active jobs in `inFlightJobs: Map<string, Promise<OCRResult>>` keyed by `${page.id}:${image.id}`. Concurrent callers reuse the existing in-flight operation.
   - **Persistence-Time Freshness Validation**: In rapid consecutive edits:
     ```text
     Edit A saved ──► Image A stored ──► OCR A starts
     User edits again ──► Edit B saved ──► Image B stored ──► page.effectiveRenderedImageId = B
     OCR A finishes later
     RunOCR re-reads latest page: page.effectiveRenderedImageId (B) !== image A
     Outdated OCR A result is discarded (suppresses OCR_COMPLETED broadcast)
     ```
   - Slow out-of-order completions never overwrite OCR for newer rendered images.
   - **No stale page writes**: jobs queue behind each other, so a job's input page can be several edits old when it runs. Status updates are applied to the freshly read page and skipped when the page no longer shows the job's image or was deleted. A queued job can therefore never revert the page to an older `renderedImageId` / `annotationData` (whose rendered image `SavePageAnnotations` has already deleted).

---

## 9. Local Image Uploads & File Persistence Architecture

Snabby supports uploading local images (PNG, JPEG/JPG, WebP, GIF, SVG) onto the Excalidraw canvas with non-destructive persistence and authoritative page bounding:

1. **Toolbar Integration**:
   - `Excalidraw` is mounted with `UIOptions={{ tools: { image: true } }}` which exposes the native image insertion tool in the Excalidraw toolbar.

2. **Binary Storage & ImageRepository Reuse**:
   - Uploaded image binaries are stored as raw `Blob` objects in `ImageRepository` (`images` object store in IndexedDB) with `id = fileId`.
   - `annotationData` remains lightweight JSON containing Excalidraw element properties (`type: 'image', fileId: 'img_user_...'`).
   - `SavePageAnnotations` converts file data URLs to Blobs and persists them in `ImageRepository`.

3. **Page Reopening & File Restoration**:
   - `GetPageEditorImage` parses `page.annotationData`, loads all user-uploaded `ImageAsset` Blobs from `ImageRepository`, converts them to base64 data URLs, and populates the `files` map.
   - `PageEditor` seeds `initialData.files` on mount so all uploaded images are restored and 100% editable.

4. **Authoritative Page Bounding & Non-Destructive Cropping**:
   - The base page (screenshot or blank A4 page) defines the **authoritative page bounds** (`originalWidth × originalHeight`).
   - `renderBoundedPageImage` uses `getElementsBounds` to calculate exact element placement and composites `excalidrawCanvas` onto `outputCanvas`.
   - Any portion of an uploaded image extending outside the base page boundary is automatically clipped in previews and PDFs.
   - In `annotationData` and IndexedDB, full element geometry and image Blobs remain untouched, allowing complete non-destructive re-editing.

5. **Page Isolation & Automatic Orphan Cleanup**:
   - Uploaded images belong strictly to their target page.
   - When saving annotations, `SavePageAnnotations` diffs active `fileId`s against stored `fileId`s and deletes unreferenced image assets.
   - When a page is deleted (`DELETE_CAPTURE`), all referenced editor image assets are deleted from `ImageRepository`.
