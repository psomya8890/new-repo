import { ApplicationEventName } from '@activepieces/ee-shared'
import { AppSystemProp, networkUtils } from '@activepieces/server-shared'
import {
    ActivepiecesError,
    ALL_PRINCIPAL_TYPES,
    assertNotNullOrUndefined,
    ErrorCode,
    PrincipalType,
    SignInRequest,
    SignUpRequest,
    SwitchPlatformRequest,
    SwitchProjectRequest,
    UserIdentityProvider,
} from '@activepieces/shared'
import { Static, Type } from '@sinclair/typebox'
import { RateLimitOptions } from '@fastify/rate-limit'
import { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { eventsHooks } from '../helper/application-events'
import { system } from '../helper/system/system'
import { platformUtils } from '../platform/platform.utils'
import { userService } from '../user/user-service'
import { authenticationService } from './authentication.service'
import { nextereOAuthService } from './nextere-oauth.service'
import { redisHealthCheck } from '../helper/redis-health-check'

export const authenticationController: FastifyPluginAsyncTypebox = async (
    app,
) => {
    app.post('/sign-up', SignUpRequestOptions, async (request) => {

        const platformId = await platformUtils.getPlatformIdForRequest(request)
        const signUpResponse = await authenticationService(request.log).signUp({
            ...request.body,
            provider: UserIdentityProvider.EMAIL,
            platformId: platformId ?? null,
        })

        eventsHooks.get(request.log).sendUserEvent({
            platformId: signUpResponse.platformId!,
            userId: signUpResponse.id,
            projectId: signUpResponse.projectId,
            ip: networkUtils.extractClientRealIp(request, system.get(AppSystemProp.CLIENT_REAL_IP_HEADER)),
        }, {
            action: ApplicationEventName.USER_SIGNED_UP,
            data: {
                source: 'credentials',
            },
        })

        return signUpResponse
    })

    app.post('/sign-in', SignInRequestOptions, async (request) => {

        const predefinedPlatformId = await platformUtils.getPlatformIdForRequest(request)
        const response = await authenticationService(request.log).signInWithPassword({
            email: request.body.email,
            password: request.body.password,
            predefinedPlatformId,
            projectId: request.body.projectId ?? null,
        })

        const responsePlatformId = response.platformId
        assertNotNullOrUndefined(responsePlatformId, 'Platform ID is required')
        eventsHooks.get(request.log).sendUserEvent({
            platformId: responsePlatformId,
            userId: response.id,
            projectId: response.projectId,
            ip: networkUtils.extractClientRealIp(request, system.get(AppSystemProp.CLIENT_REAL_IP_HEADER)),
        }, {
            action: ApplicationEventName.USER_SIGNED_IN,
            data: {},
        })

        return response
    })

    app.post('/switch-platform', SwitchPlatformRequestOptions, async (request) => {
        const user = await userService.getOneOrFail({ id: request.principal.id })
        return authenticationService(request.log).switchPlatform({
            identityId: user.identityId,
            platformId: request.body.platformId,
        })
    })

    app.post('/switch-project', SwitchProjectRequestOptions, async (request) => {
        const user = await userService.getOneOrFail({ id: request.principal.id })
        return authenticationService(request.log).switchProject({
            identityId: user.identityId,
            projectId: request.body.projectId,
            currentPlatformId: request.principal.platform.id,
        })
    })

    app.post('/oauth/nextere/callback', NextereOAuthCallbackOptions, async (request, reply) => {
        // Check Redis connection health before processing
        try {
            await redisHealthCheck(request.log).ensureConnection()
        } catch (error) {
            request.log.error({ message: 'Redis health check failed during OAuth callback', error })
            throw new Error('Service temporarily unavailable. Please try again.')
        }

        const platformId = await platformUtils.getPlatformIdForRequest(request)
        
        request.log.info({ 
            message: 'Processing Nextere OAuth callback',
            hasCode: !!request.body.code,
            hasState: !!request.body.state,
            platformId
        })
        
        const response = await nextereOAuthService(request.log).handleCallback({
            code: request.body.code,
            state: request.body.state || null,
            redirectUri: request.body.redirectUri,
            platformId: platformId ?? null,
        })
        
        console.log('===== CONTROLLER: RESPONSE FROM HANDLECALLBACK =====')
        console.log('nextereAccessToken:', response.nextereAccessToken ? 'EXISTS (length: ' + response.nextereAccessToken.length + ')' : 'MISSING')
        console.log('nextereRefreshToken:', response.nextereRefreshToken ? 'EXISTS (length: ' + response.nextereRefreshToken.length + ')' : 'MISSING')
        console.log('nextereTokenExpiresIn:', response.nextereTokenExpiresIn)
        console.log('===================================================')

        // Log token lengths for frontend sessionStorage storage
        if (response.nextereAccessToken) {
            request.log.info({ 
                message: 'Nextere access token will be sent to frontend for sessionStorage',
                userId: response.id,
                accessTokenLength: response.nextereAccessToken.length,
                expiresIn: response.nextereTokenExpiresIn,
            })
            console.log('✓ ACCESS TOKEN ready for sessionStorage (length:', response.nextereAccessToken.length, 'bytes)')
        }

        if (response.nextereRefreshToken) {
            const refreshTokenLength = response.nextereRefreshToken.length
            
            request.log.info({ 
                message: 'Refresh token will be sent to frontend for sessionStorage',
                userId: response.id,
                refreshTokenLength,
            })
            console.log('✓ REFRESH TOKEN ready for sessionStorage (length:', refreshTokenLength, 'bytes, no cookie limit)')
        } else {
            request.log.warn({ 
                message: 'No refresh token received from Nextere OAuth',
                userId: response.id,
            })
            console.log('⚠ WARNING: No refresh token from Nextere!')
        }

        eventsHooks.get(request.log).sendUserEvent({
            platformId: response.platformId!,
            userId: response.id,
            projectId: response.projectId,
            ip: networkUtils.extractClientRealIp(request, system.get(AppSystemProp.CLIENT_REAL_IP_HEADER)),
        }, {
            action: ApplicationEventName.USER_SIGNED_IN,
            data: {},
        })

        request.log.info({ 
            message: 'Nextere OAuth callback processed successfully',
            userId: response.id,
            platformId: response.platformId
        })

        // Return ALL tokens in response body for sessionStorage (no cookie size limit)
        // Frontend will store both access and refresh tokens in sessionStorage
        return {
            ...response,
            message: 'Authentication successful. Store tokens in sessionStorage.',
        }
    })

    app.post('/refresh-token', RefreshTokenRequestOptions, async (request, reply) => {
        request.log.info({ 
            message: 'Processing token refresh request',
            userId: request.principal.id,
        })
        
        // Get refresh token from request body (sent from sessionStorage on frontend)
        const refreshToken = request.body.refreshToken
        
        if (!refreshToken) {
            request.log.error({ 
                message: 'No refresh token provided in request body',
                userId: request.principal.id,
            })
            throw new ActivepiecesError({
                code: ErrorCode.INVALID_CREDENTIALS,
                params: null,
            })
        }
        
        const refreshResponse = await nextereOAuthService(request.log).refreshUserToken(
            refreshToken,
            request.principal.id
        )

        // Log new tokens that will be sent to frontend
        if (refreshResponse.newAccessToken) {
            request.log.info({ 
                message: 'New access token will be sent to frontend for sessionStorage',
                userId: request.principal.id,
                expiresIn: refreshResponse.expiresIn,
                accessTokenLength: refreshResponse.newAccessToken.length,
            })
            console.log('✓ ACCESS TOKEN REFRESHED (length:', refreshResponse.newAccessToken.length, 'bytes)')
        }

        // Log new refresh token if issued (token rotation)
        if (refreshResponse.newRefreshToken) {
            const newRefreshTokenLength = refreshResponse.newRefreshToken.length
            
            request.log.info({ 
                message: 'New refresh token will be sent to frontend for sessionStorage (token rotation)',
                userId: request.principal.id,
                refreshTokenLength: newRefreshTokenLength,
            })
            console.log('✓ REFRESH TOKEN ROTATED (new token, length:', newRefreshTokenLength, 'bytes)')
        }

        request.log.info({ 
            message: 'Token refresh successful',
            userId: request.principal.id,
        })

        // Return tokens in response body for sessionStorage
        return {
            token: refreshResponse.token,
            expiresAt: refreshResponse.expiresAt.toISOString(),
            nextereAccessToken: refreshResponse.newAccessToken,
            nextereRefreshToken: refreshResponse.newRefreshToken,
            message: 'Tokens refreshed successfully. Store in sessionStorage.',
        }
    })

    app.post('/logout', LogoutRequestOptions, async (request, reply) => {
        request.log.info({ 
            message: 'Processing logout request',
            userId: request.principal.id,
        })
        
        // Get tokens from request body (sent from sessionStorage on frontend)
        const accessToken = request.body.accessToken
        const refreshToken = request.body.refreshToken
        
        // Revoke tokens with Nextere if they exist
        if (accessToken || refreshToken) {
            try {
                await nextereOAuthService(request.log).revokeTokens(
                    accessToken || '',
                    refreshToken
                )
                request.log.info({ 
                    message: 'Nextere tokens revoked successfully',
                    userId: request.principal.id,
                })
            } catch (error) {
                // Log error but don't fail logout
                request.log.error({ 
                    message: 'Failed to revoke Nextere tokens',
                    error,
                    userId: request.principal.id,
                })
            }
        }
        
        request.log.info({ 
            message: 'Logout successful',
            userId: request.principal.id,
        })

        return {
            success: true,
            message: 'Logged out successfully. Tokens revoked. Clear sessionStorage on frontend.',
        }
    })
}

const rateLimitOptions: RateLimitOptions = {
    max: Number.parseInt(
        system.getOrThrow(AppSystemProp.API_RATE_LIMIT_AUTHN_MAX),
        10,
    ),
    timeWindow: system.getOrThrow(AppSystemProp.API_RATE_LIMIT_AUTHN_WINDOW),
}

const SwitchProjectRequestOptions = {
    config: {
        allowedPrincipals: [PrincipalType.USER],
        rateLimit: rateLimitOptions,
    },
    schema: {
        body: SwitchProjectRequest,
    },
}

const SwitchPlatformRequestOptions = {
    config: {
        allowedPrincipals: [PrincipalType.USER],
        rateLimit: rateLimitOptions,
    },
    schema: {
        body: SwitchPlatformRequest,
    },
}

const SignUpRequestOptions = {
    config: {
        allowedPrincipals: ALL_PRINCIPAL_TYPES,
        rateLimit: rateLimitOptions,
    },
    schema: {
        body: SignUpRequest,
    },
}

const SignInRequestOptions = {
    config: {
        allowedPrincipals: ALL_PRINCIPAL_TYPES,
        rateLimit: rateLimitOptions,
    },
    schema: {
        body: SignInRequest,
    },
}

const NextereOAuthCallbackRequest = Type.Object({
    code: Type.String(),
    state: Type.Optional(Type.String()),
    redirectUri: Type.String(),
})

type NextereOAuthCallbackRequest = Static<typeof NextereOAuthCallbackRequest>

const NextereOAuthCallbackOptions = {
    config: {
        allowedPrincipals: ALL_PRINCIPAL_TYPES,
        rateLimit: rateLimitOptions,
    },
    schema: {
        body: NextereOAuthCallbackRequest,
    },
}

const RefreshTokenRequestOptions = {
    config: {
        allowedPrincipals: [PrincipalType.USER], // Only authenticated users can refresh
        rateLimit: rateLimitOptions,
    },
    schema: {
        body: Type.Object({
            refreshToken: Type.String(), // Refresh token sent from sessionStorage
        }),
    },
}

const LogoutRequestOptions = {
    config: {
        allowedPrincipals: [PrincipalType.USER], // Only authenticated users can logout
        rateLimit: rateLimitOptions,
    },
    schema: {
        body: Type.Object({
            accessToken: Type.Optional(Type.String()),
            refreshToken: Type.Optional(Type.String()),
        }),
    },
}
