import { AppSystemProp } from '@activepieces/server-shared'
import { assertNotNullOrUndefined, AuthenticationResponse,
    FederatedAuthnLoginResponse,
    isNil,
    ThirdPartyAuthnProviderEnum,
    UserIdentityProvider,
} from '@activepieces/shared'
import { FastifyBaseLogger } from 'fastify'
import { authenticationService } from '../../../authentication/authentication.service'
import { system } from '../../../helper/system/system'
import { platformService } from '../../../platform/platform.service'
import { domainHelper } from '../../custom-domains/domain-helper'
import { googleAuthnProvider } from './google-authn-provider'
import { nextereAuthnProvider } from './nextere-authn-provider'

export const federatedAuthnService = (log: FastifyBaseLogger) => ({
    async login({
        platformId,
        providerName = ThirdPartyAuthnProviderEnum.GOOGLE,
    }: LoginParams): Promise<FederatedAuthnLoginResponse> {
        const { clientId } = await getClientIdAndSecret(platformId, providerName)
        
        let loginUrl: string
        if (providerName === ThirdPartyAuthnProviderEnum.NEXTERE) {
            loginUrl = await nextereAuthnProvider(log).getLoginUrl({
                clientId,
                platformId,
            })
        } else {
            loginUrl = await googleAuthnProvider(log).getLoginUrl({
                clientId,
                platformId,
            })
        }

        return {
            loginUrl,
        }
    },

    async claim({
        platformId,
        code,
        providerName = ThirdPartyAuthnProviderEnum.GOOGLE,
    }: ClaimParams): Promise<AuthenticationResponse> {
        const { clientId, clientSecret } = await getClientIdAndSecret(platformId, providerName)
        
        let idToken: { email: string; firstName: string; lastName: string }
        let provider: UserIdentityProvider
        
        if (providerName === ThirdPartyAuthnProviderEnum.NEXTERE) {
            idToken = await nextereAuthnProvider(log).authenticate({
                clientId,
                clientSecret,
                authorizationCode: code,
                platformId,
            })
            provider = UserIdentityProvider.NEXTERE
        } else {
            idToken = await googleAuthnProvider(log).authenticate({
                clientId,
                clientSecret,
                authorizationCode: code,
                platformId,
            })
            provider = UserIdentityProvider.GOOGLE
        }

        return authenticationService(log).federatedAuthn({
            email: idToken.email,
            firstName: idToken.firstName ?? 'john',
            lastName: idToken.lastName ?? 'doe',
            trackEvents: true,
            newsLetter: true,
            provider,
            predefinedPlatformId: platformId ?? null,
        })
    },
    async getThirdPartyRedirectUrl(
        platformId: string | undefined,
    ): Promise<string> {
        // For Nextere OAuth, we need to redirect to the frontend sign-in page
        // which will handle the OAuth callback
        return domainHelper.getPublicUrl({
            path: '/sign-in',
            platformId,
        })
    },
})

async function getClientIdAndSecret(platformId: string | undefined, providerName: ThirdPartyAuthnProviderEnum = ThirdPartyAuthnProviderEnum.GOOGLE) {
    if (isNil(platformId)) {
        if (providerName === ThirdPartyAuthnProviderEnum.NEXTERE) {
            return {
                clientId: system.getOrThrow(AppSystemProp.NEXTERE_CLIENT_ID),
                clientSecret: '',
            }
        }
        return {
            clientId: system.getOrThrow(AppSystemProp.GOOGLE_CLIENT_ID),
            clientSecret: system.getOrThrow(AppSystemProp.GOOGLE_CLIENT_SECRET),
        }
    }
    const platform = await platformService.getOneOrThrow(platformId)
    
    if (providerName === ThirdPartyAuthnProviderEnum.NEXTERE) {
        const clientInformation = platform.federatedAuthProviders?.nextere
        assertNotNullOrUndefined(clientInformation, 'Nextere client information is not defined')
        return {
            clientId: clientInformation.clientId,
            clientSecret: '',
        }
    }
    
    const clientInformation = platform.federatedAuthProviders.google
    assertNotNullOrUndefined(clientInformation, 'Google client information is not defined')
    return {
        clientId: clientInformation.clientId,
        clientSecret: clientInformation.clientSecret,
    }
}

type LoginParams = {
    platformId: string | undefined
    providerName?: ThirdPartyAuthnProviderEnum
}

type ClaimParams = {
    platformId: string | undefined
    code: string
    providerName?: ThirdPartyAuthnProviderEnum
}
