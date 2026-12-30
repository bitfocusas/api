import { z } from 'zod'

/**
 * Named schemas become shared components of the OpenAPI document, which routes refer to with `$ref`, rather than
 * being repeated wherever they are used.
 *
 * A schema is named with zod's `.meta({ id: 'Name' })`, which stores the name in zod's global registry. That registry
 * holds every named schema in the process, including ones from other packages, so it isn't given to the OpenAPI
 * generation directly. Instead each server has its own registry, holding only the schemas its routes use.
 */

type SchemaRegistry = z.core.$ZodRegistry<z.core.GlobalMeta>

/** Schemas of this library, which are always named */
const LIBRARY_SCHEMA_NAMES = new WeakMap<z.core.$ZodType, string>()

/**
 * Give a schema of this library its name in the OpenAPI document. This doesn't touch zod's global registry, so it
 * can't clash with names chosen by users
 */
export function nameLibrarySchema<T extends z.core.$ZodType>(schema: T, name: string): T {
	LIBRARY_SCHEMA_NAMES.set(schema, name)
	return schema
}

/** The schema each strict copy was made from, as `.strict()` makes a new schema without the metadata of the original */
const STRICT_ORIGINALS = new WeakMap<z.core.$ZodType, z.core.$ZodType>()
const STRICT_COPIES = new WeakMap<z.core.$ZodType, z.core.$ZodType>()

/**
 * Make an object schema strict, so that it refuses unknown keys. The copy is reused for the same schema, and keeps
 * the name and description of the original
 */
export function applyStrict<T extends z.ZodTypeAny>(schema: T): T {
	if (!(schema instanceof z.ZodObject)) return schema

	let strict = STRICT_COPIES.get(schema)
	if (!strict) {
		strict = schema.strict()
		STRICT_COPIES.set(schema, strict)
		STRICT_ORIGINALS.set(strict, schema)
	}
	return strict as unknown as T
}

/** The metadata of a schema, from zod's global registry */
function getMetadata(schema: z.core.$ZodType): z.core.GlobalMeta | undefined {
	const original = STRICT_ORIGINALS.get(schema)
	const meta = z.globalRegistry.get(original ?? schema)

	const libraryName = LIBRARY_SCHEMA_NAMES.get(original ?? schema)
	if (libraryName) return { ...meta, id: libraryName }
	return meta
}

/** Whether a value is a plain object or array, which may hold schemas */
function isContainer(value: unknown): value is Record<string, unknown> | unknown[] {
	if (Array.isArray(value)) return true
	if (typeof value !== 'object' || value === null) return false
	const prototype = Object.getPrototypeOf(value)
	return prototype === Object.prototype || prototype === null
}

/**
 * Builds the registry of the schemas used by the routes of a server
 */
export class RouteSchemaRegistry {
	/** The registry given to the OpenAPI generation */
	readonly registry: SchemaRegistry = z.registry<z.core.GlobalMeta>()

	readonly #visited = new WeakSet<object>()
	/** The schema which has each name. A second schema with the same name is used inline instead */
	readonly #named = new Map<string, z.core.$ZodType>()

	/**
	 * Add the schemas in a route's schema. Every schema found is added with its metadata, as the OpenAPI generation
	 * only reads metadata, such as descriptions, from the registry it is given
	 */
	addRouteSchema(routeSchema: unknown): void {
		this.#visit(routeSchema)
	}

	#visit(value: unknown): void {
		if (value instanceof z.core.$ZodType) {
			this.#addSchema(value)
		} else if (isContainer(value)) {
			if (this.#visited.has(value)) return
			this.#visited.add(value)

			for (const child of Object.values(value)) this.#visit(child)
		}
	}

	#addSchema(schema: z.core.$ZodType): void {
		if (this.#visited.has(schema)) return
		this.#visited.add(schema)

		const meta = getMetadata(schema)
		if (meta) {
			const { id, ...rest } = meta
			if (id && !this.#named.has(id)) {
				this.#named.set(id, schema)
				this.registry.add(schema, { ...rest, id })
			} else {
				this.registry.add(schema, rest)
			}
		}

		this.#visitDefinition(schema._zod.def)

		// A copy made by .describe() or .meta() refers to the schema it was copied from, so that one is needed too
		const parent = schema._zod.parent
		if (parent) this.#addSchema(parent)
	}

	/** Visit the schemas inside a schema, such as the properties of an object or the options of a union */
	#visitDefinition(def: z.core.$ZodTypeDef): void {
		for (const [key, value] of Object.entries(def)) {
			if (key === 'getter' && typeof value === 'function') {
				// z.lazy(), which may be recursive. Visited schemas are skipped, so this ends
				this.#visit((value as () => unknown)())
			} else {
				this.#visit(value)
			}
		}
	}
}

/** Keywords whose value is data, such as an example, rather than part of a schema or document */
const LITERAL_KEYWORDS = new Set(['const', 'default', 'enum', 'example', 'examples'])

/** Keywords whose value is a map, keyed by names which can be the same as a keyword (eg a property called default) */
const NAME_MAPS = new Set([
	'$defs',
	'callbacks',
	'content',
	'definitions',
	'dependentSchemas',
	'encoding',
	'headers',
	'links',
	'parameters',
	'paths',
	'patternProperties',
	'properties',
	'requestBodies',
	'response',
	'responses',
	'schemas',
	'securitySchemes',
	'webhooks',
])

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Visit every value in an OpenAPI document or JSON schema, other than those inside data such as examples */
function forEachValue(
	value: unknown,
	callback: (key: string, value: unknown, parent: Record<string, unknown>) => void,
	isNameMap = false,
) {
	if (Array.isArray(value)) {
		for (const item of value) forEachValue(item, callback)
	} else if (isObject(value)) {
		for (const [key, child] of Object.entries(value)) {
			if (!isNameMap && LITERAL_KEYWORDS.has(key)) continue
			callback(key, child, value)
			forEachValue(child, callback, !isNameMap && NAME_MAPS.has(key))
		}
	}
}

/** Visit every object in an OpenAPI document or JSON schema, including the value itself, other than inside data */
function forEachObject(value: unknown, callback: (object: Record<string, unknown>) => void) {
	if (Array.isArray(value)) {
		for (const item of value) forEachObject(item, callback)
	} else if (isObject(value)) {
		callback(value)
		forEachValue(value, (_key, child) => {
			if (isObject(child)) callback(child)
		})
	}
}

/** Whether two schemas are the same, other than that one forbids additional properties where the other doesn't say */
function isSameSchema(a: unknown, b: unknown): boolean {
	const normalise = (schema: unknown) => {
		const copy = structuredClone(schema)
		forEachObject(copy, (object) => {
			if (object.additionalProperties === false) delete object.additionalProperties
		})
		return JSON.stringify(copy)
	}
	return normalise(a) === normalise(b)
}

const COMPONENT_REF_PREFIX = '#/components/schemas/'

/**
 * Tidy the shared schemas of an OpenAPI document.
 *
 * The schemas are generated for both requests and responses, with `Input` added to the name of the request one, as
 * they can differ (eg a field with a default is optional in a request but always present in a response). The request
 * one is merged into the response one when they are the same, and any schema no route uses is removed.
 *
 * @param names The names given to the schemas, so that one which ends in `Input` itself isn't taken for a request one
 */
export function tidyComponentSchemas<T extends Record<string, unknown>>(document: T, names: Iterable<string>): T {
	// Move what prepareRouteSchema put in an allOf back next to the $ref, which OpenAPI 3.1 allows
	forEachObject(document, (object) => {
		const allOf = object.allOf
		if (!Array.isArray(allOf) || allOf.length !== 1) return
		const only = allOf[0] as Record<string, unknown>
		if (typeof only?.$ref !== 'string' || Object.keys(only).length !== 1 || '$ref' in object) return
		delete object.allOf
		object.$ref = only.$ref
	})

	const components = document.components as { schemas?: Record<string, unknown> } | undefined
	const schemas = components?.schemas
	if (!schemas) return document

	// Merge each request schema into its response one when they are the same. That a response forbids additional
	// properties while the request doesn't say is ignored: unknown properties of a request are dropped, so a client
	// following the stricter description is never refused. Comparing a pair after renaming the references to pairs
	// already merged can show it is the same too, so this repeats until nothing changes
	// Read more than once, so not an iterator
	const givenNames = new Set(names)
	const renames = new Map<string, string>()
	const rewriteRefs = (value: unknown) => {
		forEachValue(value, (key, child, parent) => {
			if (key !== '$ref' || typeof child !== 'string' || !child.startsWith(COMPONENT_REF_PREFIX)) return
			const renamed = renames.get(child.slice(COMPONENT_REF_PREFIX.length))
			if (renamed) parent.$ref = `${COMPONENT_REF_PREFIX}${renamed}`
		})
	}
	for (let changed = true; changed; ) {
		changed = false
		for (const outputName of givenNames) {
			const name = `${outputName}Input`
			if (!(name in schemas) || renames.has(name)) continue

			let same = !(outputName in schemas)
			if (!same) {
				const input = structuredClone(schemas[name])
				rewriteRefs(input)
				const output = structuredClone(schemas[outputName])
				rewriteRefs(output)
				same = isSameSchema(input, output)
			}
			if (same) {
				renames.set(name, outputName)
				changed = true
			}
		}
	}

	for (const [inputName, outputName] of renames) {
		if (!(outputName in schemas)) schemas[outputName] = schemas[inputName]
		delete schemas[inputName]
	}
	rewriteRefs(document)

	// A response's description is left next to the $ref of its schema when the schema is named, as that is where
	// @fastify/swagger reads it from. It is the description of the response, not of the schema
	for (const pathItem of Object.values((document.paths ?? {}) as Record<string, Record<string, unknown>>)) {
		for (const operation of Object.values(pathItem)) {
			const responses = (operation as { responses?: Record<string, { content?: Record<string, unknown> }> })
				?.responses
			for (const response of Object.values(responses ?? {})) {
				for (const media of Object.values(response?.content ?? {})) {
					const schema = (media as { schema?: Record<string, unknown> })?.schema
					if (schema && typeof schema.$ref === 'string') delete schema.description
				}
			}
		}
	}

	// Remove the schemas nothing refers to, starting from the routes
	const used = new Set<string>()
	const markUsed = (value: unknown) => {
		forEachValue(value, (key, child) => {
			if (key !== '$ref' || typeof child !== 'string' || !child.startsWith(COMPONENT_REF_PREFIX)) return
			const name = child.slice(COMPONENT_REF_PREFIX.length)
			if (used.has(name)) return
			used.add(name)
			markUsed(schemas[name])
		})
	}
	markUsed(document.paths)
	markUsed(document.webhooks)
	for (const name of Object.keys(schemas)) {
		if (!used.has(name)) delete schemas[name]
	}

	return document
}

/**
 * Prepare the schemas of a route, after they have been converted to JSON schema, for @fastify/swagger:
 * - The description of a named response schema is kept as the description of the response. A response refers to a
 *   named schema with only a `$ref`, from which @fastify/swagger can't read the description
 * - Anything next to a `$ref`, such as the description of a copy of a named schema, is moved into an `allOf`, as
 *   @fastify/swagger drops it otherwise. tidyComponentSchemas moves it back
 */
export function prepareRouteSchema<T extends { schema?: unknown }>(
	transformed: T,
	routeResponses: unknown,
	registry: SchemaRegistry,
): T {
	forEachObject(transformed.schema, (object) => {
		if (typeof object.$ref !== 'string' || Object.keys(object).length === 1) return
		const ref = object.$ref
		delete object.$ref
		object.allOf = [{ $ref: ref }]
	})

	const responses = (transformed.schema as { response?: Record<string, unknown> } | undefined)?.response
	if (!responses || typeof routeResponses !== 'object' || routeResponses === null) return transformed

	for (const [status, schema] of Object.entries(routeResponses)) {
		const response = responses[status] as Record<string, unknown> | undefined
		if (!(schema instanceof z.core.$ZodType) || !response || typeof response.$ref !== 'string') continue

		// @fastify/swagger takes the description of the response from its schema. tidyComponentSchemas removes it again
		const description = registry.get(schema)?.description
		if (description) response.description = description
	}
	return transformed
}
