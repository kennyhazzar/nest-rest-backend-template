import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import type { ArgumentsHost, ExecutionContext, HttpServer } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { pino } from 'pino';
import { lastValueFrom, of } from 'rxjs';
import { AllExceptionFilter } from '../exceptions';
import { LoggerInterceptor } from '../interceptors/logger-interceptor';
import { LoggerModuleOptions } from '../options/logger.module.options';
import { createValidationException } from '../i18n/validation-exception.factory';
import { createAuthTestConfiguration } from '../../../../test/fixtures/auth.configuration';

describe('M2 authentication HTTP log boundaries', () => {
  it('removes recovery query/Referer/cookie/authorization/body material from the actual Pino request binding', async () => {
    const secret = randomBytes(32).toString('hex');
    const options = await LoggerModuleOptions(
      new ConfigService({ ...createAuthTestConfiguration(), log: { level: 'silent' } }),
    );
    if (
      !options.pinoHttp ||
      Array.isArray(options.pinoHttp) ||
      !('serializers' in options.pinoHttp) ||
      !('redact' in options.pinoHttp)
    )
      throw new Error('Expected HTTP logger options');
    const chunks: string[] = [];
    const destination = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const logger = pino({ serializers: options.pinoHttp.serializers, redact: options.pinoHttp.redact }, destination);
    logger.info(
      {
        req: {
          id: 'request-safe',
          method: 'GET',
          url: `/reset-password?token=${secret}`,
          headers: {
            referer: `https://client.example/reset-password?token=${secret}`,
            cookie: `accessToken=${secret}`,
            authorization: `Bearer ${secret}`,
            'x-auth-service-key': secret,
          },
          body: { token: secret, captchaProof: secret, answer: secret },
          query: { token: secret },
        },
      },
      'CONTROLLED_REQUEST',
    );
    const output = chunks.join('');
    expect(output.includes(secret)).toBe(false);
    expect(JSON.parse(output).req).toMatchObject({ id: 'request-safe', method: 'GET', url: '/reset-password' });
    destination.end();
  });

  it('logs only a technical failure code/path for SQL parameters and recovery URLs', () => {
    const secret = randomBytes(32).toString('hex');
    const error = jest.spyOn(PinoLogger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const reply = { status: jest.fn(), send: jest.fn(), raw: { uncork: jest.fn() } };
      reply.status.mockReturnValue(reply);
      reply.send.mockReturnValue(reply);
      const host = {
        switchToHttp: () => ({
          getRequest: () => ({
            url: `/api/v1/auth/reset-password?token=${secret}`,
            method: 'POST',
            id: 'request-safe',
            headers: { referer: `https://client.example/?token=${secret}` },
          }),
          getResponse: () => reply,
        }),
      } as unknown as ArgumentsHost;
      new AllExceptionFilter({} as HttpServer).catch(new Error(`Failed query: controlled\nparams: ${secret}`), host);
      const logged = JSON.stringify(error.mock.calls);
      expect(logged.includes(secret)).toBe(false);
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ msg: 'INTERNAL_SERVER_ERROR', url: '/api/v1/auth/reset-password' }),
      );
    } finally {
      error.mockRestore();
    }
  });

  it('does not log auth response contents or invalid sensitive DTO values', async () => {
    const secret = randomBytes(32).toString('hex');
    const debug = jest.spyOn(PinoLogger.prototype, 'debug').mockImplementation(() => undefined);
    try {
      const context = {
        getType: () => 'http',
        getClass: () => class AuthProbe {},
        switchToHttp: () => ({
          getRequest: () => ({ url: `/api/v1/auth/login?token=${secret}`, headers: {}, method: 'POST' }),
          getResponse: () => ({ statusCode: 201 }),
        }),
      } as unknown as ExecutionContext;
      await lastValueFrom(
        new LoggerInterceptor().intercept(context, {
          handle: () => of({ accessToken: secret, refreshToken: secret, csrfToken: secret, proof: secret }),
        }),
      );
      expect(JSON.stringify(debug.mock.calls).includes(secret)).toBe(false);
      const validation = createValidationException([
        { property: 'newPassword', value: secret, constraints: { minLength: 'bad' } },
      ]);
      expect(JSON.stringify(validation.getResponse()).includes(secret)).toBe(false);
    } finally {
      debug.mockRestore();
    }
  });
});
