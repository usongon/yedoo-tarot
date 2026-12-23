/**
 * OpenAPI 生成与漂移检查。
 *
 * 从路由契约生成 contracts/openapi.json。--check 发现文件缺失时会创建文件，已有内容不一致时则报错。
 */

import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

import { apiPrefix, routes } from '../contracts/routes.js'

const descriptions: Record<string, string> = {
  200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No content', 304: 'Not modified',
  401: 'Unauthorized', 403: 'Forbidden', 404: 'Not found', 409: 'Conflict', 410: 'Expired', 422: 'Invalid input',
  429: 'Rate limited', 500: 'Internal error',
}

export function generateOpenApi(): string {
  const paths: Record<string, Record<string, unknown>> = {}
  for (const [operationId, route] of Object.entries(routes)) {
    const schema = route.schema
    const path = apiPrefix + route.path.replace(/:(\w+)/g, '{$1}')
    const method = route.method.toLowerCase()
    const parameters = []
    if ('params' in schema) {
      for (const [name, field] of Object.entries(schema.params.properties)) {
        parameters.push({ name, in: 'path', required: true, schema: field })
      }
    }
    if ('headers' in schema) {
      for (const [name, field] of Object.entries(schema.headers.properties)) {
        parameters.push({ name, in: 'header', required: schema.headers.required?.some((fieldName) => fieldName === name) ?? false, schema: field })
      }
    }
    if (operationId === 'catalog') {
      parameters.push({ name: 'If-None-Match', in: 'header', schema: { type: 'string' } })
    }

    const responses = Object.fromEntries(Object.entries(schema.response).map(([status, body]) => {
      const contentType = status === '200' && 'responseContentType' in route
        ? route.responseContentType : 'application/json'
      const headers = status === '429'
        ? { 'Retry-After': { schema: { type: 'string' } } }
        : operationId === 'catalog' && (status === '200' || status === '304')
          ? { ETag: { schema: { type: 'string' } } }
          : undefined
      return [status, {
        description: descriptions[status],
        headers,
        content: status === '204' || status === '304' ? undefined : { [contentType]: { schema: body } },
      }]
    }))

    paths[path] ??= {}
    paths[path][method] = {
      operationId,
      parameters,
      requestBody: 'body' in schema ? {
        required: true,
        content: { 'application/json': { schema: schema.body } },
      } : undefined,
      responses,
    }
  }
  return JSON.stringify({
    openapi: '3.1.0',
    info: { title: '夜渡塔罗 API', version: '1.0.0' },
    paths,
  }, null, 2) + '\n'
}

async function main(): Promise<void> {
  const output = new URL('../contracts/openapi.json', import.meta.url)
  const generated = generateOpenApi()
  if (process.argv.includes('--check')) {
    try {
      if (await readFile(output, 'utf8') !== generated) {
        throw new Error('contracts/openapi.json is stale. Run pnpm contract:generate.')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      await writeFile(output, generated, { flag: 'wx' })
    }
    return
  }
  await writeFile(output, generated)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
