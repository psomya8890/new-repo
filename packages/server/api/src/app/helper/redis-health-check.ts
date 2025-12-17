import { FastifyBaseLogger } from 'fastify'
import { redisConnectionFactory } from '@activepieces/server-shared'
import { system } from './system/system'
import { AppSystemProp } from '@activepieces/server-shared'

export const redisHealthCheck = (log: FastifyBaseLogger) => ({
    async checkConnection(): Promise<boolean> {
        try {
            const redisFactory = redisConnectionFactory(() => ({
                REDIS_TYPE: system.get(AppSystemProp.REDIS_TYPE) as any,
                REDIS_HOST: system.get(AppSystemProp.REDIS_HOST),
                REDIS_PORT: system.get(AppSystemProp.REDIS_PORT) || '6379',
                REDIS_USER: system.get(AppSystemProp.REDIS_USER),
                REDIS_PASSWORD: system.get(AppSystemProp.REDIS_PASSWORD),
                REDIS_DB: system.getNumber(AppSystemProp.REDIS_DB) || undefined,
                REDIS_URL: system.get(AppSystemProp.REDIS_URL),
                REDIS_USE_SSL: system.getBoolean(AppSystemProp.REDIS_USE_SSL),
                REDIS_SSL_CA_FILE: undefined,
                REDIS_SENTINEL_ROLE: undefined,
                REDIS_SENTINEL_HOSTS: undefined,
                REDIS_SENTINEL_NAME: undefined,
            }))

            const redis = await redisFactory.useExisting()
            
            // Test Redis connection with a simple ping
            const result = await redis.ping()
            
            if (result === 'PONG') {
                log.info({ message: 'Redis connection healthy' })
                return true
            } else {
                log.error({ message: 'Redis ping failed', result })
                return false
            }
        } catch (error) {
            log.error({ 
                message: 'Redis health check failed',
                error: error instanceof Error ? error.message : String(error)
            })
            return false
        }
    },

    async ensureConnection(): Promise<void> {
        const isHealthy = await this.checkConnection()
        if (!isHealthy) {
            throw new Error('Redis connection is not healthy')
        }
    }
})