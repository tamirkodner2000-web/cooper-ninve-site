import http from 'node:http'
import { createRedirectStore, handleRedirectRequest, lookupRedirect, indexRedirectRules } from '../lib/cms-redirects.cjs'

const failures = []
const check = (name, ok, detail = '') => {
  if (ok) {
    console.log(`PASS ${name}`)
    return
  }
  failures.push(name)
  console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
}

const wordpressRules = [
  {
    destinationPath: '/professional-liability-insurance',
    notes: 'old WordPress service',
    redirectType: '301',
    sourcePath: '/services/professional-liability',
  },
  {
    destinationPath: '/liability-insurance',
    redirectType: '301',
    sourcePath: '/services/3rd-party/',
  },
  {
    destinationPath: '/blog/professional-indemnity-insurance-for-electricians',
    redirectType: '301',
    sourcePath:
      'https://cooper-ninve.com/professional-liability-insurance/professional-indemnity-insurance-for-electricians/',
  },
  {
    active: false,
    destinationPath: '/contact-us',
    redirectType: '301',
    sourcePath: '/services/retired',
  },
  {
    destinationPath: 'javascript:alert(1)',
    redirectType: '301',
    sourcePath: '/services/evil',
  },
]

const rules = indexRedirectRules(wordpressRules)
const origin = 'https://tamir-kodner.com'

const professional = lookupRedirect(
  new URL('/services/professional-liability/?utm=old', origin),
  rules,
)
check('service path 301', professional?.status === 301, JSON.stringify(professional))
check(
  'service path destination',
  professional?.location === `${origin}/professional-liability-insurance`,
  professional?.location,
)

const thirdParty = lookupRedirect(new URL('/services/3rd-party', origin), rules)
check('third-party service 301', thirdParty?.status === 301)
check(
  'third-party destination',
  thirdParty?.location === `${origin}/liability-insurance`,
  thirdParty?.location,
)

const blog = lookupRedirect(
  new URL('/professional-liability-insurance/professional-indemnity-insurance-for-electricians/', origin),
  rules,
)
check('old blog slug 301', blog?.status === 301)
check(
  'old blog destination',
  blog?.location === `${origin}/blog/professional-indemnity-insurance-for-electricians`,
  blog?.location,
)

for (const path of ['/', '/about-us', '/contact-us', '/blog', '/professional-liability-insurance']) {
  check(`existing page ${path} is not redirected`, lookupRedirect(new URL(path, origin), rules) === null)
}

check('inactive rule is ignored', lookupRedirect(new URL('/services/retired', origin), rules) === null)
check('javascript destination is ignored', lookupRedirect(new URL('/services/evil', origin), rules) === null)

let fetches = 0
let clock = 1_000
const cmsPayload = { redirects: wordpressRules }
const store = createRedirectStore({
  fetchImpl: async () => {
    fetches += 1
    return {
      ok: true,
      json: async () => cmsPayload,
    }
  },
  now: () => clock,
  origin: 'https://cms.example.test',
  ttlMs: 60_000,
})

const listened = (server) =>
  new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })

const startApp = async (redirectStore) => {
  const server = http.createServer(async (req, res) => {
    const request = new Request(`http://${req.headers.host}${req.url}`, { method: req.method })
    const redirect = await handleRedirectRequest(request, redirectStore)
    if (redirect && (redirect.status === 301 || redirect.status === 302)) {
      res.writeHead(redirect.status, {
        Location: redirect.headers.get('location') || '',
      })
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><title>page</title>')
  })
  const port = await listened(server)
  return {
    async close() {
      await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    },
    port,
  }
}

const app = await startApp(store)

const read = async (path, method = 'GET') => {
  const response = await fetch(`http://127.0.0.1:${app.port}${path}`, { method, redirect: 'manual' })
  return { location: response.headers.get('location'), status: response.status, text: await response.text() }
}

const first = await read('/services/professional-liability/')
check('http service redirect status', first.status === 301, String(first.status))
check(
  'http service redirect location',
  first.location === `http://127.0.0.1:${app.port}/professional-liability-insurance`,
  first.location,
)

const second = await read('/services/3rd-party')
check('http third-party redirect status', second.status === 301, String(second.status))
check(
  'http third-party redirect location',
  second.location === `http://127.0.0.1:${app.port}/liability-insurance`,
  second.location,
)

const article = await read(
  '/professional-liability-insurance/professional-indemnity-insurance-for-electricians',
)
check('http blog redirect status', article.status === 301, String(article.status))
check(
  'http blog redirect location',
  article.location ===
    `http://127.0.0.1:${app.port}/blog/professional-indemnity-insurance-for-electricians`,
  article.location,
)

const about = await read('/about-us')
check('existing about page stays 200', about.status === 200 && about.text.includes('page'), String(about.status))

const home = await read('/')
check('homepage stays 200', home.status === 200, String(home.status))

const css = await read('/styles.css')
check('static css is not redirected', css.status === 200, String(css.status))

const contact = await read('/api/contact', 'POST')
check('contact api is not redirected', contact.status === 200, String(contact.status))

check('cms is fetched once for the cache window', fetches === 1, String(fetches))
clock += 60_000
await read('/about-us')
check('cms is fetched again after a minute', fetches === 2, String(fetches))

await app.close()

const down = createRedirectStore({
  fetchImpl: async () => {
    throw new Error('cms down')
  },
  origin: 'https://cms.example.test',
})
const downApp = await startApp(down)
const duringOutage = await fetch(`http://127.0.0.1:${downApp.port}/services/professional-liability`, {
  redirect: 'manual',
})
const outagePage = await fetch(`http://127.0.0.1:${downApp.port}/about-us`, { redirect: 'manual' })
check('cms outage does not redirect', duringOutage.status === 200, String(duringOutage.status))
check('cms outage still serves pages', outagePage.status === 200, String(outagePage.status))
await duringOutage.text()
await outagePage.text()
await downApp.close()

let staleFetches = 0
const staleStore = createRedirectStore({
  fetchImpl: async () => {
    staleFetches += 1
    if (staleFetches > 1) throw new Error('cms down')
    return { ok: true, json: async () => cmsPayload }
  },
  now: () => clock,
  origin: 'https://cms.example.test',
  ttlMs: 60_000,
  errorTtlMs: 30_000,
})
clock = 5_000
const warm = await handleRedirectRequest(new Request(`${origin}/about-us`), staleStore)
check(
  'existing page is not a redirect after a successful cms read',
  warm?.status !== 301 && warm?.status !== 302 && warm?.headers.get('x-middleware-next') === '1',
)
clock += 60_000
const stillWarm = await handleRedirectRequest(
  new Request(`${origin}/services/professional-liability`),
  staleStore,
)
check('refresh failure keeps the previous redirect', stillWarm?.status === 301, String(stillWarm?.status))
check('failed refresh did try the cms again', staleFetches === 2, String(staleFetches))

if (process.env.CMS_URL) {
  const liveOrigin = process.env.CMS_URL.replace(/\/$/, '')
  const liveResponse = await fetch(`${liveOrigin}/api/public/redirects`, {
    headers: { Accept: 'application/json' },
  })
  const liveBody = await liveResponse.json()
  const liveRules = Array.isArray(liveBody.redirects) ? liveBody.redirects : []
  check('live cms redirects 200', liveResponse.status === 200, String(liveResponse.status))
  check('live cms has at least two redirects', liveRules.length >= 2, String(liveRules.length))
  const sample = liveRules.slice(0, 2)
  for (const rule of sample) {
    const hit = lookupRedirect(new URL(rule.sourcePath, origin), indexRedirectRules(liveRules))
    check(
      `live ${rule.sourcePath} -> ${rule.destinationPath}`,
      hit?.status === Number(rule.redirectType || 301) &&
        typeof hit?.location === 'string' &&
        hit.location.endsWith(new URL(rule.destinationPath, origin).pathname),
      JSON.stringify(hit),
    )
  }
}

if (failures.length) {
  console.error(`\n${failures.length} failed`)
  process.exit(1)
}

console.log('\nAll redirect checks passed')
