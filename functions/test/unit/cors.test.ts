/**
 * Cross-origin access: what the API answers when a browser asks permission to call it.
 *
 * Calls the exported function directly, like a deployed instance. The functions emulator can't
 * show these headers: there, firebase-functions answers such requests itself, before the API sees
 * them. Runs without the emulators, with npm run test:engine.
 */
import * as assert from "node:assert/strict"
import { createServer, RequestListener, Server } from "node:http"
import { AddressInfo } from "node:net"
import { after, before, test } from "node:test"

import { api } from "../../src/index"

let server: Server
let url: string

before(async () => {
  // Express adds what the function expects of a request
  server = createServer(api as unknown as RequestListener)
  await new Promise<void>((resolve: () => void) => server.listen(0, "127.0.0.1", resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(() => {
  server.close()
  server.closeAllConnections()
})

test("a browser may remember the permission to call the API", async () => {
  // The preflight a browser sends before the app's POST with a token and a JSON body
  const res: Response = await fetch(`${url}/action`, {
    method: "OPTIONS",
    headers: {
      Origin: "https://app.example",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,content-type",
    },
  })
  assert.equal(res.status, 204)
  assert.equal(res.headers.get("access-control-max-age"), "86400", "kept for a day")
  // Which origins and headers are allowed hasn't changed
  assert.equal(res.headers.get("access-control-allow-origin"), "https://app.example")
  assert.equal(res.headers.get("access-control-allow-headers"), "authorization,content-type")
})
