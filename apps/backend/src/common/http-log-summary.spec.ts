import { randomBytes, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { ArgumentsHost, HttpServer } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter } from 'node:events';
import type { FastifyRequest, FastifyReply } from 'fastify';
import * as telemetry from '@libs/observability/logger';
import { pino } from 'pino';
import { AllExceptionFilter } from '../exceptions';
import { observeHttp } from '../interceptors/logger-interceptor';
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
    const requestId = randomUUID();
    const logger = pino({ serializers: options.pinoHttp.serializers, redact: options.pinoHttp.redact }, destination);
    logger.info(
      {
        req: {
          id: requestId,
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
    expect(JSON.parse(output).req).toEqual({ id: requestId, method: 'GET', route: 'unmatched' });
    destination.end();
  });

  it('returns only a technical failure code for SQL parameters and recovery URLs', () => {
    const secret = randomBytes(32).toString('hex');
    const requestId = randomUUID();
    const error = jest.spyOn(telemetry, 'recordEvent');
    try {
      const reply = { status: jest.fn(), send: jest.fn(), raw: { uncork: jest.fn() } };
      reply.status.mockReturnValue(reply);
      reply.send.mockReturnValue(reply);
      const host = {
        switchToHttp: () => ({
          getRequest: () => ({
            url: `/api/v1/auth/reset-password?token=${secret}`,
            method: 'POST',
            id: requestId,
            headers: { referer: `https://client.example/?token=${secret}` },
          }),
          getResponse: () => reply,
        }),
      } as unknown as ArgumentsHost;
      new AllExceptionFilter({} as HttpServer).catch(new Error(`Failed query: controlled\nparams: ${secret}`), host);
      expect(JSON.stringify(reply.send.mock.calls).includes(secret)).toBe(false);
      expect(reply.send).toHaveBeenCalledWith({
        error: expect.objectContaining({ code: 'INTERNAL_SERVER_ERROR', request_id: requestId }),
      });
      // Completion is emitted exactly once by the HTTP observer, never by the exception filter.
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it.each(['finish', 'close', 'timeout', 'aborted'])('emits one safe HTTP completion on %s', (event) => {
    const secret = randomBytes(32).toString('hex');
    const debug = jest.spyOn(telemetry, 'recordEvent');
    try {
      const raw = Object.assign(new EventEmitter(), { statusCode: 201 });
      const request = Object.assign(new EventEmitter(), { headers: { authorization: secret } });
      const requestId = randomUUID();
      observeHttp(
        {
          routeOptions: { url: '/api/v1/auth/login' },
          id: requestId,
          raw: request,
          method: 'POST',
          url: '/api/v1/auth/login?token=' + secret,
        } as unknown as FastifyRequest,
        { raw, header: jest.fn() } as unknown as FastifyReply,
      );
      (event === 'aborted' ? request : raw).emit(event);
      raw.emit('finish');
      raw.emit('close');
      expect(debug).toHaveBeenCalledTimes(1);
      expect(debug).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'http_complete',
          status: event === 'finish' ? 201 : event === 'timeout' ? 504 : 499,
          request_id: requestId,
          route: '/api/v1/auth/login',
        }),
      );
      expect(JSON.stringify(debug.mock.calls).includes(secret)).toBe(false);
      const validation = createValidationException([
        { property: 'newPassword', value: secret, constraints: { minLength: 'bad' } },
        { property: secret, value: secret, constraints: { isString: 'validation.' + secret } },
        { property: 'email', value: secret, constraints: { isEmail: 'invalid' } },
      ]);
      expect(JSON.stringify(validation.getResponse()).includes(secret)).toBe(false);
    } finally {
      debug.mockRestore();
    }
  });
});
