/**
 * Apply Payload "Redirects" on the public site.
 *
 * The CMS publishes active rules at /api/public/redirects. This module caches that
 * list for 60 seconds. A failed fetch keeps the previous list, or serves nothing
 * if there is no list yet, so a CMS outage does not break the site.
 *
 * Path normalization matches cooper-ninve-cms src/lib/redirects.ts: leading slash,
 * collapsed duplicate slashes, no trailing slash. Absolute URLs keep "https://".
 */

const PRODUCTION_CMS = 'https://cms.tamir-kodner.com'
const REDIRECT_CACHE_TTL_MS = 60_000
const REDIRECT_ERROR_TTL_MS = 30_000
const FETCH_TIMEOUT_MS = 2500

const ABSOLUTE_HTTP = /^https?:\/\//i
const OTHER_SCHEME = /^[a-z][a-z0-9+.-]*:/i

function cmsOrigin(env = process.env) {
  return String(env.COOPER_NINVE_CMS_URL || PRODUCTION_CMS).replace(/\/$/, '')
}

function repairProtocol(value) {
  return String(value || '').trim().replace(/^(https?):\/(?!\/)/i, '$1://')
}

function normalizePathname(value) {
  const raw = repairProtocol(value)
  if (!raw || OTHER_SCHEME.test(raw)) return ''
  let decoded = raw
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    return ''
  }
  if (decoded.includes('\\') || decoded.includes('\0')) return ''
  const withSlash = decoded.startsWith('/') ? decoded : `/${decoded}`
  const pathOnly = withSlash.split('?')[0].split('#')[0]
  return pathOnly.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/'
}

function sourceKey(sourcePath) {
  const repaired = repairProtocol(sourcePath)
  if (!repaired || (OTHER_SCHEME.test(repaired) && !ABSOLUTE_HTTP.test(repaired))) return ''
  if (ABSOLUTE_HTTP.test(repaired)) {
    try {
      return normalizePathname(new URL(repaired).pathname)
    } catch {
      return ''
    }
  }
  return normalizePathname(repaired)
}

function destinationTarget(destinationPath) {
  const repaired = repairProtocol(destinationPath)
  if (!repaired || (OTHER_SCHEME.test(repaired) && !ABSOLUTE_HTTP.test(repaired))) return null
  if (repaired.startsWith('//')) return null

  if (ABSOLUTE_HTTP.test(repaired)) {
    try {
      const url = new URL(repaired)
      if (url.username || url.password) return null
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
      return { absolute: url.toString(), path: normalizePathname(url.pathname) }
    } catch {
      return null
    }
  }

  const path = normalizePathname(repaired)
  if (!path) return null
  const queryIndex = repaired.indexOf('?')
  const query = queryIndex >= 0 ? repaired.slice(queryIndex).split('#')[0] : ''
  return { absolute: '', path, query }
}

function indexRedirectRules(redirects) {
  const map = new Map()
  if (!Array.isArray(redirects)) return map

  for (const rule of redirects) {
    if (!rule || rule.active === false) continue
    const key = sourceKey(rule.sourcePath)
    const target = destinationTarget(rule.destinationPath)
    if (!key || !target || map.has(key)) continue
    if (!target.absolute && target.path === key && !target.query) continue
    map.set(key, {
      status: rule.redirectType === '302' || rule.redirectType === 302 ? 302 : 301,
      target,
    })
  }

  return map
}

function lookupRedirect(requestUrl, rules) {
  const url = requestUrl instanceof URL ? requestUrl : new URL(requestUrl)
  const key = normalizePathname(url.pathname)
  if (!key || !(rules instanceof Map)) return null
  const hit = rules.get(key)
  if (!hit) return null

  if (hit.target.absolute) {
    const absolute = new URL(hit.target.absolute)
    if (absolute.origin === url.origin && normalizePathname(absolute.pathname) === key && !absolute.search) {
      return null
    }
    return { location: absolute.toString(), status: hit.status }
  }

  const location = new URL(`${hit.target.path}${hit.target.query || ''}`, url)
  if (location.origin === url.origin && normalizePathname(location.pathname) === key && !location.search) {
    return null
  }
  return { location: location.toString(), status: hit.status }
}

function shouldLookupRedirect(url, method) {
  const verb = String(method || 'GET').toUpperCase()
  if (verb !== 'GET' && verb !== 'HEAD') return false
  const pathname = url.pathname || '/'
  if (pathname === '/api' || pathname.startsWith('/api/')) return false
  if (pathname.startsWith('/assets/') || pathname.startsWith('/media-press/')) return false
  const last = pathname.split('/').pop() || ''
  if (last.includes('.')) return false
  return true
}

function createRedirectStore(options = {}) {
  const origin = String(options.origin || cmsOrigin(options.env || process.env)).replace(/\/$/, '')
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const ttlMs = options.ttlMs ?? REDIRECT_CACHE_TTL_MS
  const errorTtlMs = options.errorTtlMs ?? REDIRECT_ERROR_TTL_MS
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS
  const now = options.now || (() => Date.now())
  let cached = null
  let inflight = null

  async function load() {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetchImpl(`${origin}/api/public/redirects`, {
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      })
      if (!response || !response.ok) {
        throw new Error('CMS redirects request failed')
      }
      const body = await response.json()
      if (!body || !Array.isArray(body.redirects)) {
        throw new Error('CMS redirects payload was not a list')
      }
      return indexRedirectRules(body.redirects)
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    async rules() {
      const time = now()
      if (cached && cached.expires > time) return cached.rules
      if (!inflight) {
        inflight = load()
          .then((rules) => {
            cached = { expires: now() + ttlMs, rules }
            inflight = null
            return rules
          })
          .catch(() => {
            inflight = null
            const rules = cached?.rules || new Map()
            cached = { expires: now() + errorTtlMs, rules }
            return rules
          })
      }
      return inflight
    },
  }
}

function continueRouting() {
  return new Response(null, {
    headers: { 'x-middleware-next': '1' },
  })
}

async function handleRedirectRequest(request, store) {
  let url
  try {
    url = new URL(request.url)
  } catch {
    return continueRouting()
  }
  if (!shouldLookupRedirect(url, request.method)) return continueRouting()

  try {
    const rules = await store.rules()
    const hit = lookupRedirect(url, rules)
    if (!hit) return continueRouting()
    return new Response(null, {
      headers: {
        'Cache-Control': 'public, max-age=60, s-maxage=60',
        Location: hit.location,
      },
      status: hit.status,
    })
  } catch {
    return continueRouting()
  }
}

module.exports = {
  REDIRECT_CACHE_TTL_MS,
  REDIRECT_ERROR_TTL_MS,
  FETCH_TIMEOUT_MS,
  cmsOrigin,
  normalizePathname,
  indexRedirectRules,
  lookupRedirect,
  shouldLookupRedirect,
  createRedirectStore,
  handleRedirectRequest,
}
