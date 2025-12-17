import { FastifyBaseLogger } from 'fastify'
import { federatedAuthnService } from './federated-authn-service'

// Nextere OAuth Configuration
const NEXTERE_CONFIG = {
    issuer: 'https://dev-auth.nextere.com',
    authorizationEndpoint: 'https://dev-auth.nextere.com/connect/authorize',
    tokenEndpoint: 'https://dev-auth.nextere.com/connect/token',
    userInfoEndpoint: 'https://dev-auth.nextere.com/connect/userinfo',
    scope: 'offline_access openid profile email phone AccountService IdentityService AdministrationService SaasService CoredataService',
}

export const nextereAuthnProvider = (log: FastifyBaseLogger) => ({
    async getLoginUrl(params: GetLoginUrlParams): Promise<string> {
        const { clientId, platformId } = params
        const redirectUri = `${await federatedAuthnService(log).getThirdPartyRedirectUrl(platformId)}`
        
        const loginUrl = new URL(NEXTERE_CONFIG.authorizationEndpoint)
        loginUrl.searchParams.set('client_id', clientId)
        loginUrl.searchParams.set('redirect_uri', redirectUri)
        loginUrl.searchParams.set('scope', NEXTERE_CONFIG.scope)
        loginUrl.searchParams.set('response_type', 'code')
        loginUrl.searchParams.set('state', generateState())

        log.info({ 
            message: 'Generated Nextere login URL',
            clientId,
            redirectUri,
            scope: NEXTERE_CONFIG.scope
        })

        return loginUrl.href
    },

    async authenticate(
        params: AuthenticateParams,
    ): Promise<NextereAuthnIdToken> {
        const { clientId, clientSecret, authorizationCode, platformId } = params
        
        log.info({ 
            message: 'Starting Nextere authentication',
            clientId,
            hasCode: !!authorizationCode
        })
        
        try {
            // Exchange code for access token
            const tokenResponse = await exchangeCodeForToken(
                log,
                platformId,
                clientId,
                clientSecret,
                authorizationCode,
            )
            
            log.info({ message: 'Token exchange successful' })
            
            // Get user info using access token
            const userInfo = await getUserInfo(log, tokenResponse.access_token)
            
            log.info({ 
                message: 'User info retrieved',
                email: userInfo.email,
                hasName: !!userInfo.name
            })
            
            return {
                email: userInfo.email,
                firstName: userInfo.given_name || userInfo.name?.split(' ')[0] || 'User',
                lastName: userInfo.family_name || userInfo.name?.split(' ')[1] || '',
            }
        } catch (error) {
            log.error({ 
                message: 'Nextere authentication failed',
                error: error instanceof Error ? error.message : String(error)
            })
            throw error
        }
    },
})

const exchangeCodeForToken = async (
    log: FastifyBaseLogger,
    platformId: string | undefined,
    clientId: string,
    clientSecret: string,
    code: string,
): Promise<TokenResponse> => {
    const redirectUri = `${await federatedAuthnService(log).getThirdPartyRedirectUrl(platformId)}`
    
    const body = new URLSearchParams({
        code,
        client_id: clientId,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
    })

    // Note: Nextere doesn't require client_secret according to the configuration
    // but we'll include it if provided
    if (clientSecret) {
        body.append('client_secret', clientSecret)
    }

    log.info({ 
        message: 'Exchanging code for token',
        endpoint: NEXTERE_CONFIG.tokenEndpoint,
        clientId,
        redirectUri,
        hasClientSecret: !!clientSecret
    })

    const response = await fetch(NEXTERE_CONFIG.tokenEndpoint, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
    })

    if (!response.ok) {
        const errorText = await response.text()
        log.error({ 
            message: 'Token exchange failed',
            status: response.status,
            statusText: response.statusText,
            error: errorText
        })
        throw new Error(`Token exchange failed: ${response.status} ${response.statusText} - ${errorText}`)
    }

    const tokenData = await response.json()
    log.info({ message: 'Token exchange successful', hasAccessToken: !!tokenData.access_token })
    return tokenData
}

const getUserInfo = async (log: FastifyBaseLogger, accessToken: string): Promise<UserInfo> => {
    log.info({ 
        message: 'Fetching user info',
        endpoint: NEXTERE_CONFIG.userInfoEndpoint
    })

    const response = await fetch(NEXTERE_CONFIG.userInfoEndpoint, {
        headers: {
            'Authorization': `Bearer ${accessToken}`,
        },
    })

    if (!response.ok) {
        const errorText = await response.text()
        log.error({ 
            message: 'User info request failed',
            status: response.status,
            statusText: response.statusText,
            error: errorText
        })
        throw new Error(`User info request failed: ${response.status} ${response.statusText} - ${errorText}`)
    }

    const userInfo = await response.json()
    log.info({ 
        message: 'User info retrieved successfully',
        hasEmail: !!userInfo.email,
        hasName: !!userInfo.name
    })
    return userInfo
}

const generateState = (): string => {
    return Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15)
}

type TokenResponse = {
    access_token: string
    token_type: string
    expires_in: number
    refresh_token?: string
}

type UserInfo = {
    sub: string
    email: string
    email_verified?: boolean
    name?: string
    given_name?: string
    family_name?: string
    picture?: string
}

type GetLoginUrlParams = {
    clientId: string
    platformId: string | undefined
}

type AuthenticateParams = {
    platformId: string | undefined
    clientId: string
    clientSecret: string
    authorizationCode: string
}

export type NextereAuthnIdToken = {
    email: string
    firstName: string
    lastName: string
}