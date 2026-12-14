import { createRedirectStore, handleRedirectRequest } from './lib/cms-redirects.cjs'

const store = createRedirectStore()

export default function proxy(request: Request) {
  return handleRedirectRequest(request, store)
}
