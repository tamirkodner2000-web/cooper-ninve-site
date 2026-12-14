import { createRedirectStore, handleRedirectRequest } from './lib/cms-redirects.mjs'

const store = createRedirectStore()

export default function proxy(request: Request) {
  return handleRedirectRequest(request, store)
}
