import { expect } from 'e2e'
import {
  PAGE_H,
  PAGE_W,
  isPixelCloseTo,
  pagePoint,
  readCanvasPixel,
  tapCanvas,
  waitForKonvaFrame
} from './helpers/canvas'
import {
  test,
  addShape,
  addTextAndCommit,
  editSelectedText,
  setShapeFill,
  uploadBluePhoto
} from './helpers/editor'

const ORANGE_HEX = '#d25a36'
const BLUE_HEX = '#2f5bea'

test.describe('Local draft persistence', () => {
  test.describe('desktop full persistence and reset lifecycle', () => {
    test.beforeEach(async ({ desktop }) => {
      test.skip(!desktop, 'Desktop persistence lifecycle (guides switch, save status, and reset)')
    })

    test('persists text, shape, image, and guides across reload and clears them on Reset', async ({ openEditor, screen, browser }) => {
      const editor = await openEditor()
      const brandStatus = browser.locator('.ed-brand-status')
      const guidesSwitch = screen.getByRole('switch', 'Guides')

      await expect(brandStatus).toHaveText('A4 sheet · 8 pages')
      await expect(guidesSwitch).toHaveAttribute('aria-checked', 'true')

      // 1. Add text and a filled shape on Front cover.
      await addTextAndCommit(editor, 'Persistent headline')
      await addShape(editor, 'Rectangle')
      await setShapeFill(editor, 'Orange')

      // 2. Switch to Page 1 and upload a photo.
      await editor.pages.getByTestId('page-tile-p1').tap()
      await uploadBluePhoto(editor)

      // 3. Toggle guides off.
      await guidesSwitch.tap()
      await expect(guidesSwitch).toHaveAttribute('aria-checked', 'false')

      // Wait for debounced IndexedDB save to complete.
      await expect(brandStatus).toHaveText('A4 sheet · Saved locally')

      // 4. Reload /en/editor and verify everything restores.
      await browser.reload()
      await screen.getByTestId('active-page').waitFor()
      await waitForKonvaFrame(browser)

      await expect(screen.getByText('Draft restored')).toBeVisible()
      await expect(brandStatus).toHaveText('A4 sheet · Saved locally')
      await expect(editor.pages.getByTestId('page-tile-p1')).toHaveAttribute('aria-current', 'page')
      await expect(guidesSwitch).toHaveAttribute('aria-checked', 'false')
      await expect(screen.getByRole('image', '2 of 8 pages have content')).toBeVisible()

      // Verify restored image renders on Page 1 and preserves its metadata.
      await expect.poll(async () => isPixelCloseTo(await readCanvasPixel(editor, PAGE_W / 2, PAGE_H / 2), BLUE_HEX)).toBe(true)
      await tapCanvas(editor, await pagePoint(editor, PAGE_W / 2, PAGE_H / 2))
      await expect(browser.locator('aside.inspector').getByText('blue-600x300.png', { exact: false })).toBeVisible()

      // Verify restored shape and text on Front cover.
      await editor.pages.getByTestId('page-tile-front-cover').tap()
      await waitForKonvaFrame(browser)
      await expect.poll(async () => isPixelCloseTo(await readCanvasPixel(editor, PAGE_W / 2, PAGE_H / 2), ORANGE_HEX)).toBe(true)

      await tapCanvas(editor, await pagePoint(editor, PAGE_W * 0.35, PAGE_H * 0.2))
      await expect(browser.locator('aside.inspector').getByRole('heading', /^Text$/i, { level: 2 })).toBeVisible()
      await editSelectedText(editor)
      const textBox = screen.getByRole('textbox', 'Edit the zine text')
      await expect(textBox).toHaveValue('Persistent headline')
      await textBox.press('Escape')
      await textBox.waitFor({ state: 'hidden' })

      // 5. Confirm Reset clears both in-memory state and persisted IndexedDB draft across reload.
      await browser.onDialog(async (dialog) => {
        await dialog.accept()
      })
      await editor.pages.getByRole('button', 'Reset zine').tap()

      await expect(screen.getByRole('image', '0 of 8 pages have content')).toBeVisible()
      await expect(editor.pages.getByTestId('page-tile-front-cover')).toHaveAttribute('aria-current', 'page')
      await expect(guidesSwitch).toHaveAttribute('aria-checked', 'true')
      await expect(brandStatus).toHaveText('A4 sheet · 8 pages')
      await expect(screen.getByText(/Drop your photos/i)).toBeVisible()

      // Reload again and verify the cleared state stays empty.
      await browser.reload()
      await screen.getByTestId('active-page').waitFor()
      await waitForKonvaFrame(browser)

      await expect(screen.getByRole('image', '0 of 8 pages have content')).toBeVisible()
      await expect(editor.pages.getByTestId('page-tile-front-cover')).toHaveAttribute('aria-current', 'page')
      await expect(guidesSwitch).toHaveAttribute('aria-checked', 'true')
      await expect(screen.getByText(/Drop your photos/i)).toBeVisible()
      await expect(screen.getByText('Draft restored')).toBeHidden()
    })

    test('flushes a pending edit on immediate reload before the debounce timer fires', async ({ openEditor, screen, browser }) => {
      const editor = await openEditor()
      const guidesSwitch = screen.getByRole('switch', 'Guides')

      // Make an edit and immediately reload without waiting for "Saved locally".
      await addShape(editor, 'Rectangle')
      await guidesSwitch.tap()
      await expect(guidesSwitch).toHaveAttribute('aria-checked', 'false')
      await browser.reload()

      await screen.getByTestId('active-page').waitFor()
      await waitForKonvaFrame(browser)

      await expect(screen.getByText('Draft restored')).toBeVisible()
      await expect(screen.getByRole('image', '1 of 8 pages have content')).toBeVisible()
      await expect(guidesSwitch).toHaveAttribute('aria-checked', 'false')
    })

    test('preserves a newer unsupported draft version without overwriting it on navigation', async ({ openEditor, screen, browser }) => {
      await openEditor()

      // Seed a future-version document directly into IndexedDB.
      await browser.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open('fanzines-drafts', 1)
          req.onsuccess = () => resolve(req.result)
          req.onerror = () => reject(req.error)
        })
        try {
          await new Promise<void>((resolve, reject) => {
            const tx = db.transaction('drafts', 'readwrite')
            tx.objectStore('drafts').put({ version: 99, elements: {} }, 'draft:current')
            tx.objectStore('drafts').put(5, 'draft:revision')
            tx.oncomplete = () => resolve()
            tx.onerror = () => reject(tx.error)
          })
          return true
        } finally {
          db.close()
        }
      })

      await browser.reload()
      await screen.getByTestId('active-page').waitFor()

      await expect(screen.getByText('Newer draft format found')).toBeVisible()
      await expect(browser.locator('.ed-brand-status')).toHaveText('A4 sheet · Could not save locally')

      // Navigating pages must not overwrite the newer-version record.
      await screen.getByTestId('page-tile-p1').tap()
      await expect(screen.getByTestId('page-tile-p1')).toHaveAttribute('aria-current', 'page')

      const storedVersion = await browser.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open('fanzines-drafts', 1)
          req.onsuccess = () => resolve(req.result)
          req.onerror = () => reject(req.error)
        })
        try {
          return await new Promise<number | null>((resolve, reject) => {
            const tx = db.transaction('drafts', 'readonly')
            const req = tx.objectStore('drafts').get('draft:current')
            req.onsuccess = () => resolve((req.result as { version?: number } | undefined)?.version ?? null)
            req.onerror = () => reject(req.error)
          })
        } finally {
          db.close()
        }
      })
      expect(storedVersion).toBe(99)
    })

    test('detects multi-tab conflicts, keeps the toast open, and resolves via Reload draft or Keep this version', async ({ openEditor, app, screen, browser }) => {
      const editorA = await openEditor()
      const [tabA] = browser.tabs()
      const brandStatus = browser.locator('.ed-brand-status')

      await addShape(editorA, 'Rectangle')
      await expect(brandStatus).toHaveText('A4 sheet · Saved locally')

      // Open Tab B on the same origin and make a new edit there.
      const tabB = await browser.newTab()
      await app.open('/en/editor')
      await screen.getByTestId('active-page').waitFor()
      await expect(screen.getByText('Draft restored')).toBeVisible()

      await screen.getByTestId('page-tile-p1').tap()
      await screen.getByRole('button', 'Shape').tap()
      await screen.getByRole('menuitem', 'Circle').tap()
      await expect(brandStatus).toHaveText('A4 sheet · Saved locally')
      await expect(screen.getByRole('image', '2 of 8 pages have content')).toBeVisible()

      // Switch back to Tab A: conflict status and persistent toast with both actions must be visible.
      await tabA!.activate()
      await expect(brandStatus).toHaveText('A4 sheet · Updated in another tab')
      await expect(screen.getByText('Draft updated in another tab')).toBeVisible()
      await expect(screen.getByRole('button', 'Reload draft')).toBeVisible()
      await expect(screen.getByRole('button', 'Keep this version')).toBeVisible()

      // Resolve by reloading Tab B's newer draft into Tab A.
      await screen.getByRole('button', 'Reload draft').tap()
      await expect(brandStatus).toHaveText('A4 sheet · Saved locally')
      await expect(screen.getByRole('image', '2 of 8 pages have content')).toBeVisible()
      await expect(screen.getByTestId('page-tile-p1')).toHaveAttribute('aria-current', 'page')

      await tabB.close()
    })

    test('preserves edits across locale switch without triggering a self-conflict', async ({ openEditor, screen, browser }) => {
      const editor = await openEditor()
      const topbar = browser.locator('header.ed-topbar')

      // Add a shape and immediately switch locale while the save is still pending/flushing.
      await addShape(editor, 'Rectangle')
      await topbar.getByRole('link', 'Español').tap()

      await expect(browser).toHaveURL('/editor')
      await expect(screen.getByTestId('active-page')).toBeVisible()
      await expect(browser.locator('.ed-brand-status')).toHaveText('Pliego A4 · Guardado localmente')
      await expect(screen.getByText('Borrador actualizado en otra pestaña')).toBeHidden()
    })
  })

  test.describe('mobile reload persistence', () => {
    test.beforeEach(async ({ desktop }) => {
      test.skip(desktop, 'Mobile persistence flow')
    })

    test('restores text, shape, and uploaded image across reload on mobile', async ({ openEditor, screen, browser }) => {
      const editor = await openEditor()

      await addTextAndCommit(editor, 'Mobile headline')
      await editor.pages.getByTestId('page-tile-p1').tap()
      await addShape(editor, 'Rectangle')
      await setShapeFill(editor, 'Orange')

      await editor.pages.getByTestId('page-tile-p2').tap()
      await browser.locator('input[type="file"]').setInputFiles('tests/fixtures/blue-600x300.png')
      await expect.poll(async () => isPixelCloseTo(await readCanvasPixel(editor, PAGE_W / 2, PAGE_H / 2), BLUE_HEX)).toBe(true)

      // Wait for IndexedDB draft record to contain all 3 elements before reloading.
      await expect.poll(() => browser.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open('fanzines-drafts', 1)
          req.onsuccess = () => resolve(req.result)
          req.onerror = () => reject(req.error)
        })
        try {
          const tx = db.transaction('drafts', 'readonly')
          const draft = await new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
            const getReq = tx.objectStore('drafts').get('draft:current')
            getReq.onsuccess = () => resolve(getReq.result as Record<string, unknown> | undefined)
            getReq.onerror = () => reject(getReq.error)
          })
          return draft && typeof draft.elements === 'object' && draft.elements !== null
            ? Object.keys(draft.elements).length
            : 0
        } finally {
          db.close()
        }
      })).toBe(3)

      await browser.reload()
      await screen.getByTestId('active-page').waitFor()
      await waitForKonvaFrame(browser)

      await expect(screen.getByText('Draft restored')).toBeVisible()
      await expect(editor.pages.getByTestId('page-tile-p2')).toHaveAttribute('aria-current', 'page')
      await expect.poll(async () => isPixelCloseTo(await readCanvasPixel(editor, PAGE_W / 2, PAGE_H / 2), BLUE_HEX)).toBe(true)

      await editor.pages.getByTestId('page-tile-p1').tap()
      await waitForKonvaFrame(browser)
      await expect.poll(async () => isPixelCloseTo(await readCanvasPixel(editor, PAGE_W / 2, PAGE_H / 2), ORANGE_HEX)).toBe(true)
    })
  })
})
