import { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { ALL_PRINCIPAL_TYPES } from '@activepieces/shared'
import { redisHealthCheck } from './redis-health-check'

export const healthCheckController: FastifyPluginAsyncTypebox = async (app) => {
    app.get('/health', HealthCheckOptions, async (request, reply) => {
        const checks = {
            redis: false,
            timestamp: new Date().toISOString(),
        }

        try {
            // Check Redis connection
            checks.redis = await redisHealthCheck(request.log).checkConnection()

            const isHealthy = checks.redis
            const statusCode = isHealthy ? 200 : 503

            reply.status(statusCode).send({
                status: isHealthy ? 'healthy' : 'unhealthy',
                checks,
            })
        } catch (error) {
            request.log.error({ message: 'Health check failed', error })
            reply.status(503).send({
                status: 'unhealthy',
                checks,
                error: error instanceof Error ? error.message : String(error),
            })
        }
    })

    app.get('/health/redis', RedisHealthCheckOptions, async (request, reply) => {
        try {
            const isHealthy = await redisHealthCheck(request.log).checkConnection()
            
            reply.status(isHealthy ? 200 : 503).send({
                status: isHealthy ? 'healthy' : 'unhealthy',
                service: 'redis',
                timestamp: new Date().toISOString(),
            })
        } catch (error) {
            request.log.error({ message: 'Redis health check failed', error })
            reply.status(503).send({
                status: 'unhealthy',
                service: 'redis',
                error: error instanceof Error ? error.message : String(error),
                timestamp: new Date().toISOString(),
            })
        }
    })
}

const HealthCheckOptions = {
    config: {
        allowedPrincipals: ALL_PRINCIPAL_TYPES,
    },
}

const RedisHealthCheckOptions = {
    config: {
        allowedPrincipals: ALL_PRINCIPAL_TYPES,
    },
}