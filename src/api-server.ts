import cors from '@fastify/cors'
import fastify, {
	type FastifyError,
	type FastifyInstance,
	type FastifyPluginCallback,
	type FastifyReply,
	type FastifyRequest,
} from 'fastify'
import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'
import rateLimit from '@fastify/rate-limit'
import fastifyMetrics, { type IMetricsPluginRegisterOptions } from 'fastify-metrics'
import {
	createJsonSchemaTransform,
	createJsonSchemaTransformObject,
	serializerCompiler,
	validatorCompiler,
} from 'fastify-type-provider-zod'
import { createHash, timingSafeEqual } from 'node:crypto'
import { createRequire } from 'node:module'
import { z } from 'zod'
import {
	createStandardResponses,
	ErrorResponseSchema,
	ValidationError,
	ResponseValidationError,
	NotFoundError,
} from './validate.js'
import { applyStrict, prepareRouteSchema, RouteSchemaRegistry, tidyComponentSchemas } from './schema-names.js'

// fastify-metrics is CommonJS with an `exports.default`, which Node's ESM loader exposes as `.default`
// (bundlers and test runners may already unwrap it)
type MetricsPlugin = FastifyPluginCallback<Partial<IMetricsPluginRegisterOptions>>
const metricsModule = fastifyMetrics as unknown as MetricsPlugin | { default: MetricsPlugin }
const metricsPlugin = 'default' in metricsModule ? metricsModule.default : metricsModule

/** Token accepted by default in development, so that authenticated endpoints work out of the box */
const DEVELOPMENT_TOKEN = 'development-token-change-in-production'

/**
 * Oldest Fastify release without known security advisories (GHSA-389g-gv7q-r4x8 was fixed in 5.12.6).
 * Only checked for instances passed in through `config.fastify`; our own dependency range is already above it.
 */
const MIN_PATCHED_FASTIFY_VERSION = '5.12.6'

/** Whether a semver version (major.minor.patch, prerelease ignored) is older than `minimum` */
function isVersionOlder(version: string, minimum: string): boolean {
	const parse = (v: string) =>
		v
			.split('-')[0]
			.split('.')
			.map((part) => Number.parseInt(part, 10) || 0)
	const actual = parse(version)
	const wanted = parse(minimum)
	for (let i = 0; i < wanted.length; i++) {
		if ((actual[i] ?? 0) !== wanted[i]) return (actual[i] ?? 0) < wanted[i]
	}
	return false
}

/**
 * Compare tokens in constant time. Both sides are hashed first, so that neither the
 * contents nor the length of the configured token leak through response timing.
 */
function tokensMatch(provided: string, expected: string): boolean {
	const digest = (value: string) => createHash('sha256').update(value).digest()
	return timingSafeEqual(digest(provided), digest(expected))
}

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent'

/**
 * Read the CORS origin from an env var, where `false` turns CORS off
 */
function parseCorsOriginEnv(value: string | undefined): string | false | undefined {
	if (value === 'false') return false
	return value || undefined
}

function isPinoPrettyAvailable(): boolean {
	try {
		// pino-pretty is optional; only use it when the consumer has it installed
		createRequire(import.meta.url).resolve('pino-pretty')
		return true
	} catch {
		return false
	}
}

/**
 * Generate operationId from URL path and HTTP method
 * Converts /thing/get_v1 with GET method to thing_get_v1_get, and /users/:id with DELETE to users_id_delete
 */
function generateOperationId(url: string, method: string): string {
	const cleanUrl = url.replace(/^\//, '').toLowerCase()
	const pathPart = cleanUrl.replace(/:/g, '').replace(/\//g, '_')
	const methodPart = method.toLowerCase()
	return `${pathPart}_${methodPart}`
}

/**
 * Error handler for endpoints created with createEndpoint, so that all request validation
 * errors share one response shape. Errors it doesn't recognise are rethrown, which passes
 * them on to the Fastify instance's own error handler.
 */
function handleEndpointError(error: unknown, _request: FastifyRequest, reply: FastifyReply) {
	if (error instanceof NotFoundError) {
		return reply.code(404).send({ statusCode: 404, error: 'Not Found', message: error.message })
	}

	if (error instanceof ValidationError) {
		return reply.code(400).send(validationFailed(error.details))
	}

	// Request validation failures raised by Fastify from the route schema
	if (isFastifyValidationError(error)) {
		return reply.code(400).send(
			validationFailed(
				error.validation.map((issue) => {
					const context = error.validationContext === 'querystring' ? 'query' : error.validationContext
					const path = issue.instancePath.split('/').filter(Boolean)
					return { field: [context, ...path].join('.'), message: issue.message ?? 'Invalid value' }
				}),
			),
		)
	}

	if (error instanceof ResponseValidationError) {
		// Details are logged rather than returned, as they can reveal what the server tried to send
		return reply.code(500).send({
			statusCode: 500,
			error: 'Internal Server Error',
			message: 'Response validation failed - server returned invalid data',
		})
	}

	throw error
}

function validationFailed(details: Array<{ field: string; message: string }>) {
	return { statusCode: 400, error: 'Bad Request', message: 'Validation failed', details }
}

function isFastifyValidationError(
	error: unknown,
): error is FastifyError & Required<Pick<FastifyError, 'validation' | 'validationContext'>> {
	return error instanceof Error && Array.isArray((error as FastifyError).validation)
}

/**
 * Result from a custom API token validator function
 */
export interface AuthValidationResult<TContext = unknown> {
	/** Whether the token is valid */
	valid: boolean
	/** Optional context data to attach to the request (only if valid is true) */
	context?: TContext
	/** Optional error message (only if valid is false) */
	error?: string
}

/**
 * Custom API token validator function type
 * @param token - The bearer token extracted from the Authorization header
 * @param request - The Fastify request object for additional validation context
 * @returns Promise resolving to validation result with optional typed context
 */
export type ApiTokenValidator<TContext = unknown> = (
	token: string,
	request: FastifyRequest,
) => Promise<AuthValidationResult<TContext>> | AuthValidationResult<TContext>

/**
 * Handler for a request to an authenticated endpoint that has no Authorization header
 * @param request - The Fastify request object
 * @returns Promise resolving to validation result with optional typed context
 */
export type AnonymousAuthHandler<TContext = unknown> = (
	request: FastifyRequest,
) => Promise<AuthValidationResult<TContext>> | AuthValidationResult<TContext>

/**
 * Configuration options for the API server
 */
export interface APIServerConfig<TAuthContext = unknown> {
	/**
	 * Optional Fastify instance to use instead of creating a new one.
	 * If provided, the library will attach to your existing Fastify instance
	 * and you'll be responsible for starting/stopping it.
	 * If not provided, the library will create and manage its own instance.
	 */
	fastify?: FastifyInstance
	/** Server port (default: 3000) - Only used if fastify is not provided */
	port?: number
	/** Server host (default: 127.0.0.1) - Only used if fastify is not provided */
	host?: string
	/** Environment (default: production if NODE_ENV is 'production', otherwise development) */
	env?: 'development' | 'production'
	/** Log level (default: info) - Only used if fastify is not provided */
	logLevel?: LogLevel
	/**
	 * CORS origin (default: *)
	 * Set to `false` to not send any CORS headers, so that scripts on other origins can't read responses or make
	 * requests which need a preflight (eg json bodies). The `CORS_ORIGIN` env var can be set to `false` for the same.
	 *
	 * This does not stop browsers sending simple cross-origin requests, such as form submissions, which can still
	 * change state. Endpoints which change state need their own CSRF protection.
	 * When a Fastify instance is provided, this only stops the library registering CORS. Any CORS plugin already
	 * registered on that instance still applies
	 */
	corsOrigin?: string | false
	/** Trusted proxies */
	trustProxy?: string | string[] | boolean
	/**
	 * Bearer token for authentication or custom validator function
	 * - String: Simple token comparison
	 *   (default: API_TOKEN env var, or `development-token-change-in-production` in development only)
	 * - Function: Custom validation logic with typed context
	 */
	apiToken?: string | ApiTokenValidator<TAuthContext>
	/**
	 * Decides whether a request with no Authorization header may use authenticated endpoints, instead of always
	 * rejecting it with 401. Return `{ valid: true, context }` to let it through, for example while an application
	 * has no credentials set up yet. `{ valid: false }` rejects it with 401 as usual.
	 * A request that sends a malformed or invalid token is still rejected, this is not consulted for it.
	 * (default: none, requests without a token are always rejected)
	 */
	anonymousAuth?: AnonymousAuthHandler<TAuthContext>
	/** Rate limit max requests per window (default: 100) */
	rateLimitMax?: number
	/** Rate limit time window (default: 15m) */
	rateLimitWindow?: string
	/** IP addresses that are never rate limited (default: none) */
	rateLimitAllow?: string[]
	/** Enable Prometheus metrics endpoint at /metrics (default: true) */
	metricsEnabled?: boolean
	/**
	 * Serve Swagger UI at /docs (default: true). The OpenAPI document is generated either way, and is available
	 * from `app.instance.swagger()`
	 */
	docsEnabled?: boolean
	/** API title for Swagger docs (default: API Documentation) */
	apiTitle?: string
	/** API description for Swagger docs */
	apiDescription?: string
	/** API version for Swagger docs (default: 1.0.0) */
	apiVersion?: string
	/** Tags for Swagger docs grouping */
	apiTags?: Array<{ name: string; description: string }>
}

/**
 * Per-endpoint rate limit configuration
 */
export interface EndpointRateLimitConfig {
	/** Maximum number of requests allowed in the time window */
	max: number
	/** Time window for rate limiting (e.g., '1m', '15m', '1h') */
	timeWindow?: string
}

/**
 * Configuration for an API endpoint
 */
export interface EndpointConfig<
	TQuery extends z.ZodTypeAny = z.ZodUndefined,
	TBody extends z.ZodTypeAny = z.ZodUndefined,
	TParams extends z.ZodTypeAny = z.ZodUndefined,
	TResponse extends z.ZodTypeAny = z.ZodVoid,
	TAuthContext = undefined,
> {
	/** HTTP method */
	method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH'
	/** URL path */
	url: string
	/** Zod schema for query parameters */
	query?: TQuery
	/** Zod schema for request body */
	body?: TBody
	/** Zod schema for URL path parameters */
	params?: TParams
	/** Zod schema for successful response (usually 200) */
	response: TResponse
	/** Additional route configuration */
	config?: {
		description?: string
		tags?: string[]
		summary?: string
		operationId?: string
		deprecated?: boolean
	}
	/**
	 * Whether this endpoint requires authentication
	 * If true, adds Bearer token security requirement and 401/403 responses.
	 * The library responds 401 for a missing, invalid or expired token. 403 is documented for handlers to use when
	 * a valid token is not allowed to do something, such as a role check
	 * Also automatically applies authentication middleware
	 */
	authenticated?: boolean
	/**
	 * Per-endpoint rate limiting configuration
	 * - `false`: Disable rate limiting for this endpoint
	 * - `{ max: number, timeWindow?: string }`: Custom rate limit settings
	 * - `undefined`: Use global rate limit settings (default)
	 */
	rateLimit?: false | EndpointRateLimitConfig
	/** The actual handler function with fully typed parameters */
	handler: (
		request: FastifyRequest & {
			query: TQuery extends z.ZodTypeAny ? z.infer<TQuery> : undefined
			body: TBody extends z.ZodTypeAny ? z.infer<TBody> : undefined
			params: TParams extends z.ZodTypeAny ? z.infer<TParams> : undefined
			auth?: TAuthContext
		},
		reply: FastifyReply,
	) => Promise<z.infer<TResponse>>
}

/**
 * APIServer - A type-safe, production-ready API server powered by Fastify and Zod
 *
 * @example
 * ```typescript
 * import { APIServer } from '@bitfocusas/api';
 * import { z } from 'zod';
 *
 * const app = new APIServer({
 *   port: 3000,
 *   apiTitle: 'My API',
 * });
 *
 * app.createEndpoint({
 *   method: 'GET',
 *   url: '/users',
 *   query: z.object({ limit: z.coerce.number().default(10) }),
 *   response: z.object({ users: z.array(z.any()) }),
 *   handler: async (request) => {
 *     return { users: [] };
 *   },
 * });
 *
 * await app.start();
 * ```
 */
export class APIServer<TAuthContext = undefined> {
	private fastify: FastifyInstance
	private config: Required<
		Omit<APIServerConfig<TAuthContext>, 'apiToken' | 'anonymousAuth' | 'fastify' | 'trustProxy'>
	> & {
		apiToken?: string | ApiTokenValidator<TAuthContext>
		anonymousAuth?: AnonymousAuthHandler<TAuthContext>
		fastify?: FastifyInstance
		trustProxy?: string | string[] | boolean
	}
	private started = false
	private ownsFastifyInstance = false
	/** The schemas used by the routes, which are named in the OpenAPI document */
	private readonly routeSchemas = new RouteSchemaRegistry()

	constructor(config: APIServerConfig<TAuthContext> = {}) {
		// Merge with defaults, prioritizing config over env vars
		const env = config.env ?? (process.env.NODE_ENV === 'production' ? 'production' : 'development')
		this.config = {
			fastify: config.fastify,
			port: config.port ?? Number.parseInt(process.env.PORT || '3000', 10),
			host: config.host ?? process.env.HOST ?? '127.0.0.1',
			env,
			logLevel: config.logLevel ?? (process.env.LOG_LEVEL as LogLevel | undefined) ?? 'info',
			corsOrigin: config.corsOrigin ?? parseCorsOriginEnv(process.env.CORS_ORIGIN) ?? '*',
			trustProxy: config.trustProxy,
			// The well-known development token is never accepted in production
			apiToken:
				config.apiToken ?? process.env.API_TOKEN ?? (env === 'development' ? DEVELOPMENT_TOKEN : undefined),
			anonymousAuth: config.anonymousAuth,
			rateLimitMax: config.rateLimitMax ?? Number.parseInt(process.env.RATE_LIMIT_MAX || '100', 10),
			rateLimitWindow: config.rateLimitWindow ?? process.env.RATE_LIMIT_WINDOW ?? '15m',
			rateLimitAllow: config.rateLimitAllow ?? [],
			metricsEnabled: config.metricsEnabled ?? process.env.METRICS_ENABLED !== 'false',
			docsEnabled: config.docsEnabled ?? process.env.DOCS_ENABLED !== 'false',
			apiTitle: config.apiTitle ?? 'API Documentation',
			apiDescription: config.apiDescription ?? 'API built with Fastify, Zod, and TypeScript',
			apiVersion: config.apiVersion ?? '1.0.0',
			apiTags: config.apiTags ?? [],
		}

		if (config.fastify) {
			// Attach to the user's Fastify instance; they are responsible for starting/stopping it
			this.fastify = config.fastify
			this.ownsFastifyInstance = false

			// The caller's Fastify serves the requests, so its version matters rather than ours. A process
			// warning is used rather than the Fastify logger, which is often disabled on custom instances
			const version = config.fastify.version
			if (typeof version === 'string' && isVersionOlder(version, MIN_PATCHED_FASTIFY_VERSION)) {
				process.emitWarning(
					`The Fastify instance passed to APIServer is version ${version}, which has known security vulnerabilities. Upgrade fastify to ${MIN_PATCHED_FASTIFY_VERSION} or later.`,
					{ code: 'BITFOCUSAS_API_OUTDATED_FASTIFY' },
				)
			}
		} else {
			this.ownsFastifyInstance = true

			// Configure pretty logging for development if pino-pretty is available
			let loggerTransport: { target: string; options: Record<string, unknown> } | undefined
			if (env === 'development' && isPinoPrettyAvailable()) {
				loggerTransport = {
					target: 'pino-pretty',
					options: {
						translateTime: 'HH:MM:ss Z',
						ignore: 'pid,hostname',
					},
				}
			}

			this.fastify = fastify({
				logger: {
					level: this.config.logLevel,
					transport: loggerTransport,
				},
				ajv: {
					customOptions: {
						strict: 'log',
						keywords: ['kind', 'modifier'],
					},
				},
				trustProxy: config.trustProxy,
			})
		}

		// Set up Zod validation
		this.fastify.setValidatorCompiler(validatorCompiler)
		this.fastify.setSerializerCompiler(serializerCompiler)

		// Collect the schemas of every route, including ones added directly to the Fastify instance, so that named
		// ones are shared in the OpenAPI document
		this.fastify.addHook('onRoute', (route) => {
			this.routeSchemas.addRouteSchema(route.schema)
		})

		// Register plugins at root level - these must be registered before any routes
		this.registerPlugins()
	}

	/**
	 * Register all plugins (CORS, rate limiting, swagger, metrics)
	 * These are registered at the root level before routes are added
	 */
	private registerPlugins(): void {
		// CORS
		if (this.config.corsOrigin !== false) {
			this.fastify.register(cors, {
				origin: this.config.corsOrigin,
			})
		}

		// Rate Limiting
		this.fastify.register(rateLimit, {
			max: this.config.rateLimitMax,
			timeWindow: this.config.rateLimitWindow,
			cache: 10000,
			allowList: this.config.rateLimitAllow,
			redis: undefined,
			skipOnError: true,
			nameSpace: 'faz:',
			continueExceeding: true,
			enableDraftSpec: true,
			addHeadersOnExceeding: {
				'x-ratelimit-limit': true,
				'x-ratelimit-remaining': true,
				'x-ratelimit-reset': true,
			},
			addHeaders: {
				'x-ratelimit-limit': true,
				'x-ratelimit-remaining': true,
				'x-ratelimit-reset': true,
				'retry-after': true,
			},
		})

		// Prometheus Metrics
		if (this.config.metricsEnabled) {
			this.fastify.register(metricsPlugin, {
				endpoint: '/metrics',
				name: 'faz_api',
				routeMetrics: {
					enabled: true,
					registeredRoutesOnly: true,
					groupStatusCodes: true,
				},
			})
		}

		// Swagger documentation - must be registered before routes
		const transformRoute = createJsonSchemaTransform({ schemaRegistry: this.routeSchemas.registry })
		this.fastify.register(swagger, {
			openapi: {
				openapi: '3.1.0',
				info: {
					title: this.config.apiTitle,
					description: this.config.apiDescription,
					version: this.config.apiVersion,
				},
				servers: [
					{
						url: this.config.env === 'development' ? `http://localhost:${this.config.port}` : '/',
						description: this.config.env === 'development' ? 'Development server' : 'Production server',
					},
				],
				tags: this.config.apiTags,
				components: {
					securitySchemes: {
						bearerAuth: {
							type: 'http',
							scheme: 'bearer',
							bearerFormat: 'JWT',
							description: 'Enter your bearer token',
						},
					},
				},
			},
			transform: (document) =>
				prepareRouteSchema(transformRoute(document), document.schema?.response, this.routeSchemas.registry),
			transformObject: (document) =>
				tidyComponentSchemas(
					createJsonSchemaTransformObject({ schemaRegistry: this.routeSchemas.registry })(document),
					this.routeSchemas.registry._idmap.keys(),
				),
		})

		if (!this.config.docsEnabled) return

		this.fastify.register(swaggerUi, {
			routePrefix: '/docs',
			uiConfig: {
				docExpansion: 'list',
				deepLinking: true,
				syntaxHighlight: {
					activate: true,
					theme: 'monokai',
				},
			},
			staticCSP: true,
			transformStaticCSP: (header) => header,
		})
	}

	/**
	 * Get the underlying Fastify instance
	 * Useful for advanced customization
	 */
	get instance(): FastifyInstance {
		return this.fastify
	}

	/**
	 * Get the server configuration
	 */
	get serverConfig(): Readonly<
		Required<Omit<APIServerConfig<TAuthContext>, 'apiToken' | 'anonymousAuth' | 'fastify' | 'trustProxy'>> & {
			apiToken?: string | ApiTokenValidator<TAuthContext>
			anonymousAuth?: AnonymousAuthHandler<TAuthContext>
			fastify?: FastifyInstance
			trustProxy?: string | string[] | boolean
		}
	> {
		return this.config
	}

	/**
	 * Create and register an endpoint
	 *
	 * @example
	 * ```typescript
	 * app.createEndpoint({
	 *   method: 'POST',
	 *   url: '/users',
	 *   body: z.object({ name: z.string(), email: z.string().email() }),
	 *   response: z.object({ id: z.string(), name: z.string() }),
	 *   handler: async (request) => {
	 *     const { name, email } = request.body;
	 *     return { id: '123', name };
	 *   },
	 * });
	 * ```
	 */
	createEndpoint<
		TQuery extends z.ZodTypeAny = z.ZodUndefined,
		TBody extends z.ZodTypeAny = z.ZodUndefined,
		TParams extends z.ZodTypeAny = z.ZodUndefined,
		TResponse extends z.ZodTypeAny = z.ZodVoid,
	>(endpointConfig: EndpointConfig<TQuery, TBody, TParams, TResponse, TAuthContext>): void {
		if (endpointConfig.authenticated && this.config.apiToken === undefined) {
			throw new Error(
				`${endpointConfig.method} ${endpointConfig.url}: authenticated endpoints require apiToken (or API_TOKEN) to be set in production`,
			)
		}

		if (endpointConfig.method === 'GET' && endpointConfig.body) {
			throw new Error(`GET ${endpointConfig.url}: a body schema is not supported on GET endpoints`)
		}

		// Query, body and params have already been parsed and validated by Fastify using the route schema
		const handler = async (request: FastifyRequest, reply: FastifyReply) => {
			const result = await endpointConfig.handler(request as Parameters<typeof endpointConfig.handler>[0], reply)

			// Validate the response before sending, so that invalid or leaky data is never serialized
			const responseResult = applyStrict(endpointConfig.response).safeParse(result)
			if (!responseResult.success) {
				// Only the issues are logged: the response itself may hold secrets or personal data,
				// which is often exactly why it failed strict validation
				request.log.error({ errors: responseResult.error.issues }, 'Response validation failed')
				throw new ResponseValidationError(
					responseResult.error.issues.map((err: z.core.$ZodIssue) => ({
						field: err.path.join('.') || 'root',
						message: err.message,
					})),
				)
			}
			return result
		}

		// Generate operationId automatically from URL and method
		const autoGeneratedOperationId = generateOperationId(endpointConfig.url, endpointConfig.method)
		const operationId = endpointConfig.config?.operationId || autoGeneratedOperationId

		// Prepare response schemas including auth errors if needed
		const responses: Record<string, z.ZodTypeAny> = {
			200: applyStrict(endpointConfig.response),
		}

		// Add auth error responses if endpoint requires authentication
		if (endpointConfig.authenticated) {
			// The same schema as the other errors, so that fields such as a code sent by a handler are kept
			responses[401] = ErrorResponseSchema.describe('Unauthorized - Missing, invalid or expired token')
			responses[403] = ErrorResponseSchema.describe('Forbidden - The token is not allowed to use this endpoint')
		}

		// Register the route with Fastify after plugins are loaded
		// We use after() to ensure this route is registered after swagger is ready
		this.fastify.after(() => {
			// Provide empty params schema if no params are defined to avoid Fastify warnings
			const paramsSchema = endpointConfig.params ? applyStrict(endpointConfig.params) : z.object({}).strict()
			// Provide empty querystring schema if no query is defined to avoid Fastify warnings.
			// Unlike body and params, unknown query keys are stripped rather than rejected, so that
			// query strings added by proxies, CDNs or link trackers don't break every route
			const querystringSchema = endpointConfig.query ?? z.object({})

			// Build rate limit config for this route
			let rateLimitConfig: { rateLimit: false | { max: number; timeWindow?: string } } | undefined
			if (endpointConfig.rateLimit === false) {
				// Disable rate limiting for this endpoint
				rateLimitConfig = { rateLimit: false }
			} else if (endpointConfig.rateLimit) {
				// Custom rate limit settings for this endpoint
				rateLimitConfig = {
					rateLimit: {
						max: endpointConfig.rateLimit.max,
						...(endpointConfig.rateLimit.timeWindow
							? { timeWindow: endpointConfig.rateLimit.timeWindow }
							: {}),
					},
				}
			}

			this.fastify.route({
				method: endpointConfig.method,
				url: endpointConfig.url,
				schema: {
					deprecated: endpointConfig.config?.deprecated,
					description: endpointConfig.config?.description,
					tags: endpointConfig.config?.tags,
					summary: endpointConfig.config?.summary,
					operationId,
					querystring: querystringSchema,
					params: paramsSchema,
					// Only add body schema for methods that support it
					...(endpointConfig.method !== 'GET' && endpointConfig.body
						? { body: applyStrict(endpointConfig.body) }
						: {}),
					response: createStandardResponses(responses),
					// Add security requirement if authenticated
					...(endpointConfig.authenticated ? { security: [{ bearerAuth: [] }] } : {}),
				},
				// Apply per-route rate limit configuration
				...(rateLimitConfig ? { config: rateLimitConfig } : {}),
				// Apply authentication middleware if required
				...(endpointConfig.authenticated ? { preHandler: this.authenticateToken } : {}),
				errorHandler: handleEndpointError,
				handler,
			})
		})
	}

	/**
	 * Register authentication middleware
	 * Use this to protect specific routes
	 *
	 * @example
	 * ```typescript
	 * // Protect all routes under /api/admin
	 * app.instance.register(async (protectedScope) => {
	 *   protectedScope.addHook('onRequest', app.authenticateToken);
	 *   // Register protected endpoints here
	 * });
	 * ```
	 */
	authenticateToken = async (
		request: FastifyRequest & { auth?: TAuthContext },
		reply: FastifyReply,
	): Promise<void> => {
		const authHeader = request.headers.authorization

		if (authHeader === undefined) {
			if (this.config.anonymousAuth) {
				const result = await this.config.anonymousAuth(request)
				if (result.valid) {
					if (result.context !== undefined) {
						request.auth = result.context
					}
					return
				}
			}

			return reply.code(401).send({
				statusCode: 401,
				error: 'Unauthorized',
				message: 'Missing authorization header',
			})
		}

		const parts = authHeader.split(' ')
		if (parts.length !== 2 || parts[0] !== 'Bearer') {
			return reply.code(401).send({
				statusCode: 401,
				error: 'Unauthorized',
				message: 'Invalid authorization header format. Expected: Bearer <token>',
			})
		}

		const token = parts[1]

		// Fail closed if no token has been configured (production without apiToken/API_TOKEN)
		if (this.config.apiToken === undefined) {
			request.log.error('Authentication is not configured: set apiToken or API_TOKEN')
			return reply.code(500).send({
				statusCode: 500,
				error: 'Internal Server Error',
				message: 'Authentication is not configured',
			})
		}

		// Check if apiToken is a function (custom validator) or string (simple comparison)
		if (typeof this.config.apiToken === 'function') {
			// Custom validation with context
			const result = await this.config.apiToken(token, request)

			if (!result.valid) {
				return reply.code(401).send({
					statusCode: 401,
					error: 'Unauthorized',
					message: result.error || 'Invalid token',
				})
			}

			// Attach auth context to request
			if (result.context !== undefined) {
				request.auth = result.context
			}
		} else {
			// Static token, compared in constant time
			if (!tokensMatch(token, this.config.apiToken)) {
				return reply.code(401).send({
					statusCode: 401,
					error: 'Unauthorized',
					message: 'Invalid token',
				})
			}
		}

		// Token is valid, continue to route handler
	}

	/**
	 * Start the API server
	 *
	 * If you provided your own Fastify instance via the config, this method
	 * will not start the server (you're responsible for starting it yourself).
	 * If the library created its own instance, this will start it.
	 *
	 * @returns Promise that resolves when server is ready (or immediately if using provided instance)
	 */
	async start(): Promise<void> {
		if (this.started) {
			throw new Error('Server is already started')
		}

		// If user provided their own Fastify instance, don't start it
		if (!this.ownsFastifyInstance) {
			this.started = true
			this.logReady('API server attached to Fastify instance', `http://localhost:${this.config.port}`)
			return
		}

		try {
			await this.fastify.listen({
				port: this.config.port,
				host: this.config.host,
			})
		} catch (err) {
			this.fastify.log.error({ err }, 'Failed to start server')
			throw err
		}

		this.started = true
		this.logReady('API server is running', this.fastify.listeningOrigin)
	}

	private logReady(message: string, origin: string): void {
		this.fastify.log.info(
			{
				...(this.config.docsEnabled ? { docs: `${origin}/docs` } : {}),
				...(this.config.metricsEnabled ? { metrics: `${origin}/metrics` } : {}),
				rateLimit: `${this.config.rateLimitMax} requests per ${this.config.rateLimitWindow}`,
			},
			message,
		)
	}

	/**
	 * Stop the API server gracefully
	 *
	 * If you provided your own Fastify instance via the config, this method
	 * will not close it (you're responsible for closing it yourself).
	 * If the library created its own instance, this will close it.
	 */
	async stop(): Promise<void> {
		if (!this.started) {
			return
		}

		// If user provided their own Fastify instance, don't close it
		if (!this.ownsFastifyInstance) {
			this.started = false
			return
		}

		await this.fastify.close()
		this.started = false
	}

	/**
	 * Setup graceful shutdown handlers
	 * This is optional but recommended for production
	 */
	setupGracefulShutdown(): void {
		const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM']
		signals.forEach((signal) => {
			process.on(signal, async () => {
				this.fastify.log.info(`${signal} received, closing server`)
				await this.stop()
				process.exit(0)
			})
		})
	}
}
