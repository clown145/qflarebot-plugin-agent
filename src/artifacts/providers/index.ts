import { ArtifactRegistry } from '../registry.js'
import { DocxProvider } from './docx-provider.js'
import { PdfProvider } from './pdf-provider.js'
import { PptxProvider } from './pptx-provider.js'
import { XlsxProvider } from './xlsx-provider.js'

export { DocxProvider, checkXmlWellFormed } from './docx-provider.js'
export { PdfProvider } from './pdf-provider.js'
export { PptxProvider } from './pptx-provider.js'
export { XlsxProvider, colIndexToLetter, colLetterToIndex, parseCellRef, parseRangeRef } from './xlsx-provider.js'

/** 创建注册了 DOCX / PDF / PPTX / XLSX 四大标准 Provider 的默认注册表 */
export function createDefaultArtifactRegistry(): ArtifactRegistry {
  return new ArtifactRegistry()
    .register(new DocxProvider())
    .register(new PdfProvider())
    .register(new PptxProvider())
    .register(new XlsxProvider())
}
