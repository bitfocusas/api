import { describe, it, expect, afterEach } from 'vitest'
import { z } from '../../src/index'
import { type AnyAPIServer, useTestServers } from '../helpers'

describe('Docs', () => {
	const createServer = useTestServers()

	afterEach(() => {
		delete process.env.DOCS_ENABLED
	})

	function addEndpoint(server: AnyAPIServer) {
		server.createEndpoint({
			method: 'GET',
			url: '/test',
			response: z.object({ ok: z.boolean() }),
			handler: async () => ({ ok: true }),
		})
	}

	it('can turn off the docs, and still generate the OpenAPI document', async () => {
		const server = createServer({ docsEnabled: false })
		addEndpoint(server)

		expect((await server.instance.inject({ url: '/docs' })).statusCode).toBe(404)
		expect((await server.instance.inject({ url: '/docs/json' })).statusCode).toBe(404)

		await server.instance.ready()
		const spec = server.instance.swagger() as { paths: Record<string, unknown> }
		expect(spec.paths).toHaveProperty('/test')
	})

	it('can turn off the docs with DOCS_ENABLED', async () => {
		process.env.DOCS_ENABLED = 'false'
		const server = createServer()
		addEndpoint(server)

		expect((await server.instance.inject({ url: '/docs' })).statusCode).toBe(404)
		expect(server.serverConfig.docsEnabled).toBe(false)
	})
})
