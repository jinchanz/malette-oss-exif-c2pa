import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const routes = new Map([
  ['/', 'demo/index.html'], ['/demo/', 'demo/index.html'], ['/demo/index.html', 'demo/index.html'],
  ['/demo/demo.css', 'demo/demo.css'], ['/demo/demo.js', 'demo/demo.js'],
  ['/src/index.js', 'src/index.js'], ['/src/index.d.ts', 'src/index.d.ts']
])
const types = { html: 'text/html', css: 'text/css', js: 'text/javascript', ts: 'text/plain' }

export function serve(port = Number(process.env.PORT ?? 4173)) {
  return createServer(async (request, response) => {
    const file = routes.get(request.url.split('?')[0])
    if (!file || !['GET', 'HEAD'].includes(request.method)) {
      response.writeHead(404).end()
      return
    }
    try {
      const bytes = await readFile(new URL('../' + file, import.meta.url))
      response.writeHead(200, {
        'Content-Type': types[file.split('.').at(-1)] + '; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; img-src 'self' blob: data:; connect-src 'none'; base-uri 'none'; object-src 'none'"
      })
      response.end(bytes)
    } catch {
      response.writeHead(500).end()
    }
  }).listen(port, '127.0.0.1')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = serve()
  server.on('listening', () => console.log('http://127.0.0.1:' + server.address().port))
}
