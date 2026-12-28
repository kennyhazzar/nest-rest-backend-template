import { BadRequestException, ValidationError } from '@nestjs/common';

import * as messages from './en/validation.json';

// Only public DTO field names can be reflected. Dynamic keys, array indexes and raw values are omitted.
const dtoFields = new Set([
  'accessToken',
  'action',
  'answer',
  'birthday',
  'blocked',
  'captchaProof',
  'challengeId',
  'channels',
  'code',
  'configJson',
  'content',
  'context',
  'count',
  'country',
  'csrfToken',
  'currentPassword',
  'defaultDifficulty',
  'description',
  'difficulty',
  'email',
  'expectedActiveConfigId',
  'externalId',
  'file',
  'fileId',
  'gender',
  'generator',
  'id',
  'isRead',
  'key',
  'language',
  'locale',
  'middleName',
  'name',
  'newPassword',
  'notificationChannels',
  'page',
  'password',
  'per_page',
  'phone',
  'proof',
  'refreshToken',
  'requestId',
  'retryFailed',
  'roleId',
  'subject',
  'surname',
  'templateCode',
  'theme',
  'title',
  'token',
  'type',
  'userId',
  'value',
  'verified',
  'versionId',
]);

type ValidationMessage = {
  message: string;
  args: { property: string };
};

const constraintToTranslationKey: Record<string, string> = {
  isDefined: 'validation.IS_DEFINED',
  isEmpty: 'validation.IS_EMPTY',
  isNotEmpty: 'validation.IS_NOT_EMPTY',
  isPhoneNumber: 'validation.IS_PHONE_NUMBER',
  isUUID: 'validation.IS_UUID',
  isNumber: 'validation.IS_NUMBER',
  isInt: 'validation.IS_INT',
  isEnum: 'validation.IS_ENUM',
  isString: 'validation.IS_STRING',
  isDate: 'validation.IS_DATE',
  isEmail: 'validation.IS_EMAIL',
  isBoolean: 'validation.IS_BOOLEAN',
  isUrl: 'validation.IS_URL',
  isJSON: 'validation.IS_JSON',
  isPositive: 'validation.IS_POSITIVE',
  isOptional: 'validation.IS_OPTIONAL',
  matches: 'validation.MATCHES',
  min: 'validation.MIN',
  minLength: 'validation.MIN_LENGTH',
  max: 'validation.MAX',
  maxLength: 'validation.MAX_LENGTH',
  length: 'validation.LENGTH',
  validateNested: 'validation.VALIDATE_NESTED',
};

// A message array on an arbitrary HttpException is never a validation result.
const projected = new WeakMap<Error, readonly ValidationMessage[]>();
export function validationDetails(error: Error) {
  return projected.get(error);
}

export function createValidationException(errors: ValidationError[]): BadRequestException {
  const clean = errors.flatMap(flattenValidationErrors);
  const failure = new BadRequestException({ message: clean });
  projected.set(failure, clean);
  return failure;
}

function flattenValidationErrors(error: ValidationError): ValidationMessage[] {
  const property = dtoFields.has(error.property) ? error.property : 'field';
  const details = Object.entries(error.constraints ?? {}).map(([constraint, raw]) => {
    const key = raw.startsWith('validation.') ? raw.slice('validation.'.length) : '';
    const message =
      key !== 'default' && Object.hasOwn(messages, key) && typeof messages[key as keyof typeof messages] === 'string'
        ? raw
        : Object.hasOwn(constraintToTranslationKey, constraint)
          ? constraintToTranslationKey[constraint]
          : 'validation.INVALID';
    return Object.freeze({ message, args: Object.freeze({ property }) });
  });
  return [...details, ...(error.children ?? []).flatMap(flattenValidationErrors)];
}
