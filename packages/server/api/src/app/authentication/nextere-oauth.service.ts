import { FastifyBaseLogger } from 'fastify'
import axios from 'axios'
import {
    ActivepiecesError,
    ApEdition,
    AuthenticationResponse,
    ErrorCode,
    UserIdentityProvider,
} from '@activepieces/shared'
import { authenticationService } from './authentication.service'
import { cryptoUtils } from '@activepieces/server-shared'
import { system } from '../helper/system/system'
import { userIdentityService } from './user-identity/user-identity-service'

// Nextere OAuth Configuration
const NEXTERE_CONFIG = {
    issuer: 'https://auth.nextere.com',
    authorizationEndpoint: 'https://auth.nextere.com/connect/authorize',
    tokenEndpoint: 'https://auth.nextere.com/connect/token',
    userInfoEndpoint: 'https://auth.nextere.com/connect/userinfo',
    revocationEndpoint: 'https://auth.nextere.com/connect/revocat',
    clientId: 'onboarding_flow',
    scope: 'offline_access openid profile email phone AccountService IdentityService AdministrationService SaasService CoredataService',
    // Note: Client secret not needed according to configuration
    clientSecret: '',
}

interface HandleCallbackParams {
    code: string
    state: string | null
    redirectUri: string
    platformId: string | null
}

interface NextereTokenResponse {
    access_token: string
    refresh_token?: string
    id_token?: string
    token_type: string
    expires_in: number
    scope?: string
}

interface NextereUserInfo {
    sub: string
    email?: string
    email_verified?: boolean
    name?: string
    given_name?: string
    family_name?: string
    phone_number?: string
    [key: string]: unknown
}

export const nextereOAuthService = (log: FastifyBaseLogger) => ({
    async handleCallback(
        params: HandleCallbackParams,
    ): Promise<AuthenticationResponse & { userInfo?: NextereUserInfo; nextereAccessToken?: string; nextereRefreshToken?: string; nextereTokenExpiresIn?: number }> {
        const { code, redirectUri, platformId } = params

        try {
            // Step 1: Exchange authorization code for tokens
            log.info({ message: 'Exchanging authorization code for tokens' })
            const tokenResponse = await this.exchangeCodeForTokens(code, redirectUri)

            // Step 2: Fetch user information from Nextere
            log.info({ message: 'Fetching user information from Nextere' })
            const userInfo = await this.fetchUserInfo(tokenResponse.access_token)

            // Step 3: Create or login the user in Activepieces
            log.info({ message: 'Creating or logging in user', email: userInfo.email })
            const authResponse = await this.createOrLoginUser(userInfo, platformId, log)

            // Tokens will be stored in httpOnly cookies by the controller
            log.info({ message: 'OAuth tokens will be stored in httpOnly cookies', email: userInfo.email })

            // Log tokens before returning
            console.log('===== TOKENS TO BE STORED IN COOKIES =====')
            console.log('Access Token:', tokenResponse.access_token ? 'EXISTS (length: ' + tokenResponse.access_token.length + ')' : 'MISSING')
            console.log('Refresh Token:', tokenResponse.refresh_token ? 'EXISTS (length: ' + tokenResponse.refresh_token.length + ')' : 'MISSING')
            console.log('Expires In:', tokenResponse.expires_in)
            console.log('==========================================')

            // Return authentication response with user info and tokens for cookie storage
            return {
                ...authResponse,
                userInfo,
                nextereAccessToken: tokenResponse.access_token, // For cookie storage
                nextereRefreshToken: tokenResponse.refresh_token, // For cookie storage
                nextereTokenExpiresIn: tokenResponse.expires_in,
            }
        } catch (error) {
            log.error({ error, message: 'Nextere OAuth callback failed' })
            
            if (axios.isAxiosError(error)) {
                throw new ActivepiecesError({
                    code: ErrorCode.INVALID_CREDENTIALS,
                    params: null,
                })
            }
            
            throw error
        }
    },

    async exchangeCodeForTokens(
        code: string,
        redirectUri: string,
    ): Promise<NextereTokenResponse> {
        const params = new URLSearchParams({
            grant_type: 'authorization_code',
            code: code,
            redirect_uri: redirectUri,
            client_id: NEXTERE_CONFIG.clientId,
        })

        // If client_secret is required, add it
        if (NEXTERE_CONFIG.clientSecret) {
            params.append('client_secret', NEXTERE_CONFIG.clientSecret)
        }

        const response = await axios.post<NextereTokenResponse>(
            NEXTERE_CONFIG.tokenEndpoint,
            params.toString(),
            {
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
            },
        ).catch(error => {
            log.error({
                message: 'Token exchange failed with Nextere',
                status: error.response?.status,
                statusText: error.response?.statusText,
                errorData: error.response?.data,
                endpoint: NEXTERE_CONFIG.tokenEndpoint,
                hasClientSecret: !!NEXTERE_CONFIG.clientSecret,
            })
            throw error
        })

        // Log what tokens we received
        log.info({
            message: 'Tokens received from Nextere',
            hasAccessToken: !!response.data.access_token,
            hasRefreshToken: !!response.data.refresh_token,
            hasIdToken: !!response.data.id_token,
            tokenType: response.data.token_type,
            expiresIn: response.data.expires_in,
            scope: NEXTERE_CONFIG.scope,
        })

        // BULLETPROOF LOGGING - Show EVERYTHING from Nextere
        console.log('===== NEXTERE TOKEN RESPONSE =====')
        console.log('Full response data:', JSON.stringify(response.data, null, 2))
        console.log('Access Token:', response.data.access_token ? 'EXISTS (length: ' + response.data.access_token.length + ')' : 'MISSING')
        console.log('Refresh Token:', response.data.refresh_token ? 'EXISTS (length: ' + response.data.refresh_token.length + ')' : 'MISSING')
        console.log('ID Token:', response.data.id_token ? 'EXISTS' : 'MISSING')
        console.log('Token Type:', response.data.token_type)
        console.log('Expires In:', response.data.expires_in)
        console.log('Scope returned:', response.data.scope)
        console.log('All keys in response:', Object.keys(response.data))
        console.log('===================================')

        // CRITICAL CHECK
        if (!response.data.refresh_token) {
            console.log('⚠️⚠️⚠️ WARNING: NEXTERE DID NOT RETURN A REFRESH TOKEN! ⚠️⚠️⚠️')
            console.log('This usually means:')
            console.log('1. The client is not configured for refresh tokens in Nextere admin')
            console.log('2. The offline_access scope was not approved')
            console.log('3. The authorization request needs prompt=consent parameter')
            console.log('Requested scope was:', NEXTERE_CONFIG.scope)
        }

        return response.data
    },

    async fetchUserInfo(accessToken: string): Promise<NextereUserInfo> {
        const response = await axios.get<NextereUserInfo>(
            NEXTERE_CONFIG.userInfoEndpoint,
            {
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                },
            },
        )

        return response.data
    },

    async createOrLoginUser(
        userInfo: NextereUserInfo,
        platformId: string | null,
        log: FastifyBaseLogger,
    ): Promise<AuthenticationResponse> {
        const email = userInfo.email

        if (!email) {
            throw new ActivepiecesError({
                code: ErrorCode.INVALID_CREDENTIALS,
                params: null,
            })
        }

        // Use federatedAuthn which handles both new users and existing users
        log.info({ message: 'Authenticating user via Nextere OAuth', email })
        
        // For Community Edition, always pass null platformId to create a personal platform with project
        const edition = system.getEdition()
        const effectivePlatformId = edition === ApEdition.COMMUNITY ? null : platformId
        
        log.info({ 
            message: 'Platform ID for OAuth user',
            edition,
            originalPlatformId: platformId,
            effectivePlatformId,
        })
        
        const authResponse = await authenticationService(log).federatedAuthn({
            email,
            firstName: userInfo.given_name || userInfo.name || 'Nextere',
            lastName: userInfo.family_name || 'User',
            trackEvents: true,
            newsLetter: false,
            provider: UserIdentityProvider.NEXTERE,
            predefinedPlatformId: effectivePlatformId,
        })

        return authResponse
    },

    async refreshAccessToken(
        refreshToken: string,
    ): Promise<NextereTokenResponse> {
        log.info({ message: 'Refreshing Nextere access token' })
        
        const params = new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            client_id: NEXTERE_CONFIG.clientId,
        })

        // If client_secret is required, add it
        if (NEXTERE_CONFIG.clientSecret) {
            params.append('client_secret', NEXTERE_CONFIG.clientSecret)
        }

        const response = await axios.post<NextereTokenResponse>(
            NEXTERE_CONFIG.tokenEndpoint,
            params.toString(),
            {
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
            },
        ).catch(error => {
            log.error({
                message: 'Token refresh failed with Nextere',
                status: error.response?.status,
                statusText: error.response?.statusText,
                errorData: error.response?.data,
                endpoint: NEXTERE_CONFIG.tokenEndpoint,
            })
            throw new ActivepiecesError({
                code: ErrorCode.INVALID_CREDENTIALS,
                params: null,
            })
        })

        log.info({ 
            message: 'Successfully refreshed Nextere access token',
            expiresIn: response.data.expires_in,
        })
        
        return response.data
    },

    async refreshUserToken(refreshToken: string, userId: string): Promise<{ token: string, expiresAt: Date, newAccessToken: string, newRefreshToken?: string, expiresIn: number }> {
        log.info({ message: 'Refreshing user token using Nextere refresh token', userId })
        
        if (!refreshToken) {
            throw new ActivepiecesError({
                code: ErrorCode.INVALID_CREDENTIALS,
                params: null,
            })
        }

        // Refresh the Nextere token
        const newTokenResponse = await this.refreshAccessToken(refreshToken)

        // Get user to generate new Activepieces JWT
        const authResponse = await authenticationService(log).federatedAuthnWithUserId({
            userId,
        })

        // New tokens will be stored in httpOnly cookies by the controller
        log.info({ message: 'Refreshed OAuth tokens will be stored in httpOnly cookies', userId })

        return {
            token: authResponse.token,
            expiresAt: new Date(Date.now() + (7 * 24 * 60 * 60 * 1000)), // 7 days
            newAccessToken: newTokenResponse.access_token, // Return new access token
            newRefreshToken: newTokenResponse.refresh_token, // Return new refresh token if provided
            expiresIn: newTokenResponse.expires_in, // Token expiry time
        }
    },

    async revokeTokens(accessToken: string, refreshToken?: string): Promise<void> {
        log.info({ message: 'Revoking Nextere OAuth tokens' })

        // Revoke access token
        if (accessToken) {
            try {
                await this.revokeToken(accessToken, 'access_token')
                log.info({ message: 'Access token revoked successfully' })
            } catch (error) {
                log.error({ message: 'Failed to revoke access token', error })
                // Continue to revoke refresh token even if access token revocation fails
            }
        }

        // Revoke refresh token
        if (refreshToken) {
            try {
                await this.revokeToken(refreshToken, 'refresh_token')
                log.info({ message: 'Refresh token revoked successfully' })
            } catch (error) {
                log.error({ message: 'Failed to revoke refresh token', error })
            }
        }

        log.info({ message: 'Token revocation completed' })
    },

    async revokeToken(token: string, tokenTypeHint: 'access_token' | 'refresh_token'): Promise<void> {
        const params = new URLSearchParams({
            token: token,
            token_type_hint: tokenTypeHint,
            client_id: NEXTERE_CONFIG.clientId,
        })

        // Add client_secret if available
        if (NEXTERE_CONFIG.clientSecret) {
            params.append('client_secret', NEXTERE_CONFIG.clientSecret)
        }

        await axios.post(
            NEXTERE_CONFIG.revocationEndpoint,
            params.toString(),
            {
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
            },
        ).catch(error => {
            log.error({
                message: 'Token revocation failed',
                status: error.response?.status,
                statusText: error.response?.statusText,
                errorData: error.response?.data,
                endpoint: NEXTERE_CONFIG.revocationEndpoint,
                tokenType: tokenTypeHint,
            })
            throw error
        })

        log.info({ 
            message: 'Token revoked with Nextere',
            tokenType: tokenTypeHint,
        })
    },
})

