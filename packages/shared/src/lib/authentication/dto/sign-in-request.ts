import { Static, Type } from '@sinclair/typebox'
import { EmailType, PasswordType } from '../../user/user'
import { Nullable } from '../../common/base-model'

export const SignInRequest = Type.Object({
    email: EmailType,
    password: PasswordType,
    projectId: Nullable(Type.String()),
})

export type SignInRequest = Static<typeof SignInRequest>
