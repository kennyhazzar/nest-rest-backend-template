import { SetMetadata } from '@nestjs/common';

export const CLEAR_AUTH_COOKIES_ON_FAILURE = 'auth:clear-cookies-on-auth-failure';
export const ClearAuthCookiesOnFailure = () => SetMetadata(CLEAR_AUTH_COOKIES_ON_FAILURE, true);
