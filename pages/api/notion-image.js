import sharp from 'sharp'
import { convertFileCdnUrl } from '@/lib/db/notion/convertFileCdnUrl'

export const config = {
  api: {
    // 图片二进制可能超过默认 4MB 响应限制
    responseLimit: false
  },
  maxDuration: 30
}

// 只代理 Notion 官方文件 CDN，避免被当作开放代理（SSRF）
const ALLOWED_HOSTS = new Set(['file.notion.com', 'file.notion.so'])
const ALLOWED_PATH_PREFIX = '/f/f/'
const MAX_SOURCE_BYTES = 20 * 1024 * 1024
// 与 next.config.js images.deviceSizes 的最大值保持一致，
// 避免调高 IMAGE_COMPRESS_WIDTH 后被静默截断
const MAX_OUTPUT_WIDTH = 3840
const DEFAULT_WIDTH = 1080
const DEFAULT_QUALITY = 80
const UPSTREAM_TIMEOUT_MS = 15000
// Notion 官方图片代理：接受 attachment:${id}:${name} 形式，服务端会把 HEIC
// 转成 JPEG，并支持 width 参数——这两件事签名直链都做不到（直链只认签名，
// 加 width 会被忽略）。这里固定用官方域名而不是 NOTION_HOST：该请求由服务端
// 发出、不经过浏览器，而 NOTION_HOST 上挂的自建反代不一定支持 attachment 形式。
const NOTION_IMAGE_ORIGIN = 'https://www.notion.so'

/**
 * 校验并解析来源地址，非法地址返回 null
 */
function parseSourceUrl(value) {
  if (typeof value !== 'string' || !value) {
    return null
  }

  try {
    const url = new URL(value)
    if (
      url.protocol !== 'https:' ||
      !ALLOWED_HOSTS.has(url.hostname) ||
      !url.pathname.startsWith(ALLOWED_PATH_PREFIX)
    ) {
      return null
    }
    return url
  } catch {
    return null
  }
}

function parsePositiveInt(value, fallback, max) {
  // 重复的查询参数会被 Next 解析成数组，这里只接受单值
  if (Array.isArray(value)) {
    return fallback
  }
  const parsed = Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback
  }
  return Math.min(parsed, max)
}

// 这些格式转成静态 WebP 会丢帧或丢失矢量特性，直接透传原图
const PASSTHROUGH_CONTENT_TYPES = new Set(['image/svg+xml', 'image/gif'])
// sharp 的预编译 libvips 不带 HEVC 解码插件（libde265），HEIC/HEIF 解不开，
// 而且浏览器也无法直接渲染，只能交给 Notion 图片代理转码
const HEIC_CONTENT_TYPES = new Set([
  'image/heic',
  'image/heif',
  'image/heic-sequence',
  'image/heif-sequence'
])
const HEIC_EXTENSION = /\.hei(cf?)$/i

function normalizeContentType(header) {
  if (typeof header !== 'string' || !header) {
    return ''
  }
  return header.split(';')[0].trim().toLowerCase()
}

function sendImage(res, buffer, contentType, cacheControl) {
  res.setHeader('Cache-Control', cacheControl)
  res.setHeader('Content-Type', contentType || 'application/octet-stream')
  res.setHeader('Content-Length', buffer.length)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  // 不返回响应对象，避免 Next 认为 handler 返回了值
  res.status(200).send(buffer)
}

/**
 * 压缩失败时回退到 Notion 签名直链，保证图片仍然可见
 */
function fallbackToSource(res, sourceUrl) {
  res.setHeader('Cache-Control', 'no-store')
  res.redirect(302, sourceUrl.toString())
}

/**
 * 来源是否是 HEIC/HEIF。签名直链的扩展名在请求前就能确定，
 * 命中时跳过直链下载，省掉一次几 MB 的原图传输。
 */
function isHeicSource(sourceUrl) {
  return HEIC_EXTENSION.test(sourceUrl.pathname)
}

/**
 * 把签名直链换成 Notion 图片代理地址；无法还原 attachment 标识时返回 null。
 * 代理地址的域名固定，attachment 标识与 block id 都做 URL 编码，
 * 因此不会把用户可控内容拼进域名或路径分隔符。
 */
function buildNotionProxyUrl(sourceUrl, width) {
  const attachment = convertFileCdnUrl(sourceUrl.toString())
  if (!attachment) {
    return null
  }
  const proxyUrl = new URL(
    `${NOTION_IMAGE_ORIGIN}/image/${encodeURIComponent(attachment)}`
  )
  proxyUrl.searchParams.set('table', 'block')
  const blockId = sourceUrl.searchParams.get('id')
  if (blockId) {
    proxyUrl.searchParams.set('id', blockId)
  }
  if (width) {
    // 让 Notion 先按桶降采样，避免把原图整张拉回来
    proxyUrl.searchParams.set('width', String(width))
  }
  return proxyUrl
}

async function fetchSource(sourceUrl) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS)
  try {
    const response = await fetch(sourceUrl, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        Accept: 'image/avif,image/webp,image/jpeg,image/png,image/*;q=0.8',
        'User-Agent': 'NotionNext-ImageCompressor'
      }
    })
    if (!response.ok) {
      return { error: `upstream ${response.status}` }
    }
    // 先按 Content-Length 拦截超大文件，避免把内存撑爆
    const declaredLength = Number(response.headers.get('content-length') || 0)
    if (Number.isFinite(declaredLength) && declaredLength > MAX_SOURCE_BYTES) {
      return { error: `upstream too large: ${declaredLength}` }
    }
    const buffer = Buffer.from(await response.arrayBuffer())
    if (!buffer.length) {
      return { error: 'upstream empty body' }
    }
    if (buffer.length > MAX_SOURCE_BYTES) {
      return { error: `upstream too large: ${buffer.length}` }
    }
    return {
      buffer,
      contentType: normalizeContentType(response.headers.get('content-type'))
    }
  } catch (error) {
    return { error: error?.message || String(error) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 压缩并发送图片。已经写出响应时返回 true；
 * 解不开（例如 HEIC）返回 false，由调用方继续兜底。
 */
async function sendCompressed(res, source, cacheControl, width, quality) {
  const { buffer, contentType } = source

  if (PASSTHROUGH_CONTENT_TYPES.has(contentType)) {
    sendImage(res, buffer, contentType, cacheControl)
    return true
  }

  if (HEIC_CONTENT_TYPES.has(contentType)) {
    return false
  }

  try {
    const image = sharp(buffer, { failOn: 'none' })
    const metadata = await image.metadata()

    // 兜底：Content-Type 缺失或不准时，用多帧特征识别动图
    if ((metadata.pages || 1) > 1 || metadata.format === 'gif') {
      sendImage(
        res,
        buffer,
        contentType || `image/${metadata.format}`,
        cacheControl
      )
      return true
    }

    const output = await image
      .rotate() // 按 EXIF 方向校正
      .resize({ width, withoutEnlargement: true })
      .webp({ quality })
      .toBuffer()

    // 原图已经比压缩结果更小时，压缩没有意义
    if (output.length >= buffer.length) {
      sendImage(
        res,
        buffer,
        contentType || `image/${metadata.format}`,
        cacheControl
      )
      return true
    }

    sendImage(res, output, 'image/webp', cacheControl)
    return true
  } catch (error) {
    console.error('[notion-image] compress failed:', error?.message || error)
    return false
  }
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET')
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  const sourceUrl = parseSourceUrl(req.query.url)
  if (!sourceUrl) {
    return res.status(400).json({ error: 'Invalid Notion image URL' })
  }

  const width = parsePositiveInt(req.query.w, DEFAULT_WIDTH, MAX_OUTPUT_WIDTH)
  const quality = parsePositiveInt(req.query.q, DEFAULT_QUALITY, 100)
  // 压缩产物会被 CDN 与浏览器长期缓存，来源地址本身带签名，天然唯一
  const cacheControl = 'public, max-age=31536000, s-maxage=31536000, immutable'

  // HEIC/HEIF 直链浏览器渲染不了，sharp 也解不开，直接改走 Notion 图片代理；
  // 其他格式先按直链压缩，直链失败或解不开时再兜一次代理（代理不依赖签名，
  // 签名过期或原图超过体积上限时同样能救回来）。
  if (!isHeicSource(sourceUrl)) {
    const source = await fetchSource(sourceUrl)
    if (source.error) {
      console.warn('[notion-image] fetch failed:', source.error)
    } else if (
      await sendCompressed(res, source, cacheControl, width, quality)
    ) {
      return
    }
  }

  const proxyUrl = buildNotionProxyUrl(sourceUrl, width)
  if (proxyUrl) {
    const proxied = await fetchSource(proxyUrl)
    if (proxied.error) {
      console.warn('[notion-image] notion proxy failed:', proxied.error)
    } else if (
      await sendCompressed(res, proxied, cacheControl, width, quality)
    ) {
      return
    }
  }

  return fallbackToSource(res, sourceUrl)
}
