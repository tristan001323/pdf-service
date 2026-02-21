// PDF Service - MuPDF WASM microservice (AGPL-3.0)
// Provides PDF text extraction and redaction via HTTP API

import express from "express"
import cors from "cors"
import * as mupdf from "mupdf"

const app = express()
const PORT = parseInt(process.env.PORT || "3001", 10)
const API_KEY = process.env.PDF_SERVICE_KEY

// Middleware
app.use(cors({ origin: process.env.CORS_ORIGIN || "*" }))
app.use(express.json({ limit: "50mb" }))

// Auth middleware
function authenticate(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  if (!API_KEY) return next() // No key configured = no auth (dev mode)
  const auth = req.headers.authorization
  if (auth === `Bearer ${API_KEY}`) return next()
  res.status(401).json({ error: "Unauthorized" })
}

// Health check
app.get("/health", (_req, res) => {
  res.json({ status: "ok" })
})

// Extract text, lines, and images from a PDF
app.post("/extract-text", authenticate, (req, res) => {
  try {
    const { pdf_base64 } = req.body
    if (!pdf_base64) {
      res.status(400).json({ error: "pdf_base64 is required" })
      return
    }

    const pdfBuffer = new Uint8Array(Buffer.from(pdf_base64, "base64"))
    const doc = new mupdf.PDFDocument(pdfBuffer)
    const pageCount = doc.countPages()

    const pages: { page: number; text: string }[] = []
    const lines: {
      text: string
      page: number
      bbox: [number, number, number, number]
      chars: { c: string; x: number; y: number; fontSize: number; fontName: string }[]
    }[] = []
    const images: { page: number; bbox: [number, number, number, number] }[] = []

    for (let pageIdx = 0; pageIdx < pageCount; pageIdx++) {
      const page = doc.loadPage(pageIdx)
      const stext = page.toStructuredText()

      // Plain text per page
      pages.push({ page: pageIdx, text: stext.asText() })

      // Structured lines
      let currentLine: (typeof lines)[0] | null = null
      stext.walk({
        beginLine(bbox: mupdf.Rect) {
          currentLine = {
            text: "",
            page: pageIdx,
            bbox: [bbox[0], bbox[1], bbox[2], bbox[3]],
            chars: [],
          }
        },
        onChar(c: string, origin: mupdf.Point, font: mupdf.Font, size: number) {
          if (currentLine) {
            currentLine.text += c
            currentLine.chars.push({
              c,
              x: origin[0],
              y: origin[1],
              fontSize: size,
              fontName: font.getName(),
            })
          }
        },
        endLine() {
          if (currentLine && currentLine.text.trim().length > 0) {
            lines.push(currentLine)
          }
          currentLine = null
        },
        onImageBlock(bbox: mupdf.Rect) {
          images.push({
            page: pageIdx,
            bbox: [bbox[0], bbox[1], bbox[2], bbox[3]],
          })
        },
      })
    }

    res.json({ pages, lines, images })
  } catch (error) {
    console.error("extract-text error:", error)
    res.status(500).json({
      error: error instanceof Error ? error.message : "Extraction failed",
    })
  }
})

// Apply redactions to a PDF
app.post("/redact", authenticate, (req, res) => {
  try {
    const { pdf_base64, text_redactions, rect_redactions, photo_redactions } = req.body as {
      pdf_base64: string
      text_redactions?: { text: string; replacement: string; page: number }[]
      rect_redactions?: { page: number; rect: [number, number, number, number] }[]
      photo_redactions?: { page: number; bbox: [number, number, number, number] }[]
    }

    if (!pdf_base64) {
      res.status(400).json({ error: "pdf_base64 is required" })
      return
    }

    let pdfBuffer = new Uint8Array(Buffer.from(pdf_base64, "base64"))

    // Apply text-based redactions
    if (text_redactions && text_redactions.length > 0) {
      const doc = new mupdf.PDFDocument(pdfBuffer)
      const pageCount = doc.countPages()

      const byPage = new Map<number, typeof text_redactions>()
      for (const r of text_redactions) {
        if (!byPage.has(r.page)) byPage.set(r.page, [])
        byPage.get(r.page)!.push(r)
      }
      const globalRedactions = text_redactions.filter((r) => r.page === -1)

      for (let pageIdx = 0; pageIdx < pageCount; pageIdx++) {
        const pageRedactions = [
          ...(byPage.get(pageIdx) || []),
          ...globalRedactions,
        ]
        if (pageRedactions.length === 0) continue

        const page = doc.loadPage(pageIdx) as mupdf.PDFPage

        for (const redaction of pageRedactions) {
          const searchResults = page.search(redaction.text)
          for (const quads of searchResults) {
            const annot = page.createAnnotation("Redact")
            for (const quad of quads) {
              annot.addQuadPoint(quad)
            }
            let minX = Infinity,
              minY = Infinity,
              maxX = -Infinity,
              maxY = -Infinity
            for (const quad of quads) {
              for (let i = 0; i < 8; i += 2) {
                minX = Math.min(minX, quad[i])
                maxX = Math.max(maxX, quad[i])
              }
              for (let i = 1; i < 8; i += 2) {
                minY = Math.min(minY, quad[i])
                maxY = Math.max(maxY, quad[i])
              }
            }
            annot.setRect([minX, minY, maxX, maxY])
            if (redaction.replacement) {
              annot.setContents(redaction.replacement)
            }
          }
        }

        page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_REMOVE)
      }

      const buf = doc.saveToBuffer("compress")
      const arr = buf.asUint8Array()
      pdfBuffer = new Uint8Array(arr)
    }

    // Apply rectangle-based redactions
    if (rect_redactions && rect_redactions.length > 0) {
      const doc = new mupdf.PDFDocument(pdfBuffer)

      const byPage = new Map<number, typeof rect_redactions>()
      for (const r of rect_redactions) {
        if (!byPage.has(r.page)) byPage.set(r.page, [])
        byPage.get(r.page)!.push(r)
      }

      for (const [pageIdx, pageRects] of byPage) {
        const page = doc.loadPage(pageIdx) as mupdf.PDFPage
        for (const r of pageRects) {
          const annot = page.createAnnotation("Redact")
          annot.setRect(r.rect)
        }
        page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_REMOVE)
      }

      const buf = doc.saveToBuffer("compress")
      const arr = buf.asUint8Array()
      pdfBuffer = new Uint8Array(arr)
    }

    // Apply photo/image redactions
    if (photo_redactions && photo_redactions.length > 0) {
      const doc = new mupdf.PDFDocument(pdfBuffer)

      for (const img of photo_redactions) {
        const page = doc.loadPage(img.page) as mupdf.PDFPage
        const annot = page.createAnnotation("Redact")
        annot.setRect(img.bbox)
        page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_REMOVE)
      }

      const buf = doc.saveToBuffer("compress")
      const arr = buf.asUint8Array()
      pdfBuffer = new Uint8Array(arr)
    }

    const resultBase64 = Buffer.from(pdfBuffer).toString("base64")
    res.json({ pdf_base64: resultBase64 })
  } catch (error) {
    console.error("redact error:", error)
    res.status(500).json({
      error: error instanceof Error ? error.message : "Redaction failed",
    })
  }
})

app.listen(PORT, () => {
  console.log(`PDF Service running on port ${PORT}`)
})
