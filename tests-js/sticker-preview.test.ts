import { readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'

import { expect, it } from 'vitest'

const ui = new URL('../app/ui/', import.meta.url)
const source = (path: string) => readFileSync(new URL(path, ui), 'utf8')

function sourceFunction(script: string, name: string) {
  const start = script.indexOf(`function ${name}(`)
  const end = script.indexOf('\n}', start)
  if (start < 0 || end < 0) {
    throw new Error(`Missing function: ${name}`)
  }

  return script.slice(start, end + 2)
}

it('measures sticker history via the same preview URL as Markdown and reserves the original for the lightbox', () => {
  const session = 'session-fixture'
  const sticker = `/api/workspace-ui/session-sticker/${session}/${'a'.repeat(64)}.gif`
  const full = `/app/chates${sticker}`
  const attachment = `/api/workspace-ui/session-file/${session}/artifacts/photo.png`
  const sourceText = `![贴纸](/app/old-name${sticker})\n![普通图片](${attachment})`
  const context = createContext({
    BASE: '/app/chates',
    DOM: { escAttr: (value: string) => value },
    document: { addEventListener: () => {} },
    splitContent: () => ({ images: [] }),
  })
  const tabs = source('js/chat/tabs.js')
  for (const name of ['chatImgSrc', 'chatImgPreviewSrc', '_msgImgUrls']) {
    runInContext(sourceFunction(tabs, name), context)
  }
  runInContext(tabs.match(/^function _imgSrcOk.*$/m)![0], context)
  runInContext(source('scripts/marked.min.js'), context)
  runInContext('window = globalThis', context)
  runInContext(source('js/core/markdown.js'), context)
  const html = context.renderMarkdown(sourceText, false)
  expect(html).toContain(`src="${full}?preview=1" data-full="${full}"`)
  expect(html).toContain(`src="/app/chates${attachment}"`)
  expect(context._msgImgUrls({ content: sourceText })).toEqual([`${full}?preview=1`, attachment])
})
