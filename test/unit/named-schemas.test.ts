import { describe, it, expect } from 'vitest'
import { ErrorResponseSchema, z } from '../../src/index'
import { type AnyAPIServer, useTestServers } from '../helpers'

// biome-ignore lint/suspicious/noExplicitAny: OpenAPI documents are loosely typed
type OpenAPIDoc = any

/** Schema names are global, so each test uses its own */
let nameCounter = 0
function uniqueName(name: string): string {
	nameCounter++
	return `${name}${nameCounter}`
}

describe('Named schemas', () => {
	const createServer = useTestServers()

	async function getSpec(server: AnyAPIServer): Promise<OpenAPIDoc> {
		await server.instance.ready()
		return structuredClone(server.instance.swagger())
	}

	const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })

	it('shares a named schema between the routes which use it', async () => {
		const name = uniqueName('User')
		const User = z.object({ id: z.string().describe('The id of the user'), name: z.string() }).meta({ id: name })

		const server = createServer()
		server.createEndpoint({
			method: 'GET',
			url: '/users',
			response: z.object({ users: z.array(User) }),
			handler: async () => ({ users: [] }),
		})
		server.createEndpoint({
			method: 'GET',
			url: '/user',
			response: z.object({ user: User }),
			handler: async () => ({ user: { id: '1', name: 'a' } }),
		})
		const spec = await getSpec(server)

		expect(spec.paths['/users'].get.responses['200'].content['application/json'].schema.properties.users).toEqual({
			type: 'array',
			items: ref(name),
		})
		expect(spec.paths['/user'].get.responses['200'].content['application/json'].schema.properties.user).toEqual(
			ref(name),
		)
		expect(spec.components.schemas[name]).toMatchObject({
			type: 'object',
			properties: { id: { type: 'string', description: 'The id of the user' }, name: { type: 'string' } },
		})
	})

	it('names a schema used as the whole body or response, keeping it strict', async () => {
		const name = uniqueName('Config')
		const Config = z.object({ host: z.string() }).describe('The configuration').meta({ id: name })

		const server = createServer()
		server.createEndpoint({
			method: 'GET',
			url: '/config',
			response: Config,
			handler: async () => ({ host: 'a' }),
		})
		server.createEndpoint({
			method: 'POST',
			url: '/config',
			body: Config,
			response: Config,
			handler: async (request) => request.body,
		})
		const spec = await getSpec(server)

		const get = spec.paths['/config'].get
		const post = spec.paths['/config'].post
		expect(get.responses['200'].content['application/json'].schema).toEqual(ref(name))
		expect(get.responses['200'].description).toBe('The configuration')
		expect(post.requestBody.content['application/json'].schema).toEqual(ref(name))
		expect(spec.components.schemas[name]).toMatchObject({
			description: 'The configuration',
			additionalProperties: false,
		})

		// The body is still refused when it has unknown keys
		const res = await server.instance.inject({ method: 'POST', url: '/config', payload: { host: 'a', other: 1 } })
		expect(res.statusCode).toBe(400)
	})

	it('only includes the named schemas the routes use', async () => {
		const usedName = uniqueName('Used')
		const unusedName = uniqueName('Unused')
		const Used = z.object({ a: z.string() }).meta({ id: usedName })
		// Named in zod's global registry, as a schema of another package might be
		z.object({ b: z.string() }).meta({ id: unusedName })

		const server = createServer()
		server.createEndpoint({
			method: 'GET',
			url: '/used',
			response: z.object({ used: Used }),
			handler: async () => ({ used: { a: '' } }),
		})
		const spec = await getSpec(server)

		expect(Object.keys(spec.components.schemas).sort()).toEqual(['ErrorResponse', usedName].sort())
	})

	it('has one schema for requests and responses when they are the same', async () => {
		const sameName = uniqueName('Same')
		const differentName = uniqueName('WithDefault')
		const Same = z.object({ a: z.string() }).meta({ id: sameName })
		// A field with a default is optional in a request, but always in a response
		const WithDefault = z.object({ b: z.string().default('x') }).meta({ id: differentName })

		const server = createServer()
		server.createEndpoint({
			method: 'POST',
			url: '/echo',
			body: z.object({ same: Same, withDefault: WithDefault }),
			response: z.object({ same: Same, withDefault: WithDefault }),
			handler: async (request) => request.body,
		})
		const spec = await getSpec(server)

		const names = Object.keys(spec.components.schemas)
		expect(names).toContain(sameName)
		expect(names).not.toContain(`${sameName}Input`)
		expect(names).toContain(differentName)
		expect(names).toContain(`${differentName}Input`)

		const body = spec.paths['/echo'].post.requestBody.content['application/json'].schema
		expect(body.properties.same).toEqual(ref(sameName))
		expect(body.properties.withDefault).toEqual(ref(`${differentName}Input`))
	})

	it('keeps a name which ends in Input', async () => {
		const requestName = `${uniqueName('Create')}Input`
		const Request = z.object({ a: z.string() }).meta({ id: requestName })
		// Differs between requests and responses, so has an InputInput version too
		const Bare = z.object({ b: z.string().default('x') }).meta({ id: 'Input' })

		const server = createServer()
		server.createEndpoint({
			method: 'POST',
			url: '/create',
			body: z.object({ request: Request, bare: Bare }),
			response: z.object({ bare: Bare }),
			handler: async (request) => ({ bare: request.body.bare }),
		})
		const spec = await getSpec(server)

		const schemas = spec.components.schemas
		expect(Object.keys(schemas).sort()).toEqual(['ErrorResponse', 'Input', 'InputInput', requestName].sort())
		expect(schemas.Input.required).toEqual(['b'])
		expect(schemas.InputInput.required).toBeUndefined()

		const body = spec.paths['/create'].post.requestBody.content['application/json'].schema
		expect(body.properties.request).toEqual(ref(requestName))
		expect(body.properties.bare).toEqual(ref('InputInput'))
		const response = spec.paths['/create'].post.responses['200'].content['application/json'].schema
		expect(response.properties.bare).toEqual(ref('Input'))
	})

	it('merges a named schema which only matches once the schemas it uses are merged', async () => {
		const parentName = uniqueName('Parent')
		const childName = uniqueName('Child')
		const Child = z.object({ a: z.string() }).meta({ id: childName })
		// Named before its child, so it is compared before the child is merged
		const Parent = z.object({ child: Child }).meta({ id: parentName })

		const server = createServer()
		server.createEndpoint({
			method: 'POST',
			url: '/parent',
			body: Parent,
			response: Parent,
			handler: async (request) => request.body,
		})
		const spec = await getSpec(server)

		expect(Object.keys(spec.components.schemas).sort()).toEqual(['ErrorResponse', childName, parentName].sort())
	})

	it('refuses a name which is another name with Input added', async () => {
		// The request copy of User would be named UserInput too. tidyComponentSchemas relies on this being refused,
		// as it would otherwise take the UserInput schema for the request copy of User
		const name = uniqueName('User')
		const User = z.object({ a: z.string() }).meta({ id: name })
		const UserInput = z.object({ a: z.string() }).meta({ id: `${name}Input` })

		const server = createServer()
		server.createEndpoint({
			method: 'GET',
			url: '/users',
			response: z.object({ user: User, input: UserInput }),
			handler: async () => ({ user: { a: '' }, input: { a: '' } }),
		})

		await expect(getSpec(server)).rejects.toThrow(/Collision detected/)
	})

	it('leaves examples and defaults as they are', async () => {
		const name = uniqueName('Example')
		const example = { allOf: [{ $ref: 'literal' }], nested: { additionalProperties: false } }
		const Example = z
			.object({ data: z.record(z.string(), z.unknown()).default({ $ref: `#/components/schemas/${name}Input` }) })
			.meta({ id: name, examples: [{ data: example }] })

		const server = createServer()
		server.createEndpoint({
			method: 'POST',
			url: '/example',
			body: z.object({ example: Example }),
			response: z.object({ example: Example }),
			handler: async (request) => request.body,
		})
		const spec = await getSpec(server)

		for (const schema of [spec.components.schemas[name], spec.components.schemas[`${name}Input`]]) {
			expect(schema.examples).toEqual([{ data: example }])
			expect(schema.properties.data.default).toEqual({ $ref: `#/components/schemas/${name}Input` })
		}
	})

	it('refers to a named schema from a copy of it with its own description', async () => {
		const name = uniqueName('Address')
		const Address = z.object({ street: z.string() }).meta({ id: name })

		const server = createServer()
		server.createEndpoint({
			method: 'GET',
			url: '/person',
			response: z.object({ home: Address.describe('Where they live'), work: Address }),
			handler: async () => ({ home: { street: '' }, work: { street: '' } }),
		})
		const spec = await getSpec(server)

		const properties = spec.paths['/person'].get.responses['200'].content['application/json'].schema.properties
		expect(properties.home).toEqual({ ...ref(name), description: 'Where they live' })
		expect(properties.work).toEqual(ref(name))
	})

	it('names schemas of routes added directly to the Fastify instance', async () => {
		const server = createServer()
		server.instance.after(() => {
			server.instance.route({
				method: 'GET',
				url: '/direct',
				schema: { response: { 200: z.string(), 404: ErrorResponseSchema } },
				handler: async () => 'ok',
			})
		})
		const spec = await getSpec(server)

		expect(spec.paths['/direct'].get.responses['404'].content['application/json'].schema).toEqual(
			ref('ErrorResponse'),
		)
	})

	it('shares the error responses', async () => {
		const server = createServer()
		server.createEndpoint({
			method: 'GET',
			url: '/private',
			authenticated: true,
			response: z.object({}),
			handler: async () => ({}),
		})
		const spec = await getSpec(server)

		const responses = spec.paths['/private'].get.responses
		expect(responses['400'].content['application/json'].schema).toEqual(ref('ErrorResponse'))
		expect(responses['401'].content['application/json'].schema).toEqual(ref('ErrorResponse'))
		expect(responses['401'].description).toBe('Unauthorized - Missing, invalid or expired token')
		expect(responses['403'].content['application/json'].schema).toEqual(ref('ErrorResponse'))
		expect(responses['403'].description).toBe('Forbidden - The token is not allowed to use this endpoint')
		expect(responses['500'].content['application/json'].schema).toEqual(ref('ErrorResponse'))
	})
})
