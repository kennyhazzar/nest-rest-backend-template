import { Body, Controller, Get, Post, Req } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { IsString } from 'class-validator';
import { FastifyRequest } from 'fastify';
import { Logger } from 'nestjs-pino';

import { configureBackendApplication, createBackendAdapter } from './bootstrap';
import { I18nService } from './i18n';
import { createAuthTestConfiguration } from '../../../test/fixtures/auth.configuration';

class BootstrapInput {
  @IsString()
  name!: string;
}

@Controller('bootstrap-probe')
class BootstrapProbeController {
  @Get()
  get(@Req() request: FastifyRequest) {
    return { cookie: request.cookies.probe ?? null, language: request.language };
  }

  @Post()
  validate(@Body() input: BootstrapInput) {
    return input;
  }

  @Post('multipart')
  async upload(@Req() request: FastifyRequest) {
    const file = await request.file();
    return { content: file ? (await file.toBuffer()).toString('utf8') : null };
  }
}

describe('Shared backend HTTP configuration', () => {
  let app: NestFastifyApplication;
  let shutdownHooks: jest.SpyInstance;

  beforeAll(async () => {
    const config = new ConfigService({
      ...createAuthTestConfiguration(),
      host: { environment: 'production', origin: 'https://client.example' },
      settings: { language: 'en' },
      swagger: { enabled: false },
    });
    const logger = { log: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn(), verbose: jest.fn() };
    const module = await Test.createTestingModule({
      controllers: [BootstrapProbeController],
      providers: [I18nService, { provide: ConfigService, useValue: config }, { provide: Logger, useValue: logger }],
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(createBackendAdapter());
    shutdownHooks = jest.spyOn(app, 'enableShutdownHooks');
    await configureBackendApplication(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('registers production signal shutdown hooks for owned transport cleanup', () => {
    expect(shutdownHooks).toHaveBeenCalledWith(['SIGINT', 'SIGTERM']);
  });

  it('uses the prefix, response envelope, cookie parsing and language pipeline', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/bootstrap-probe',
      headers: { cookie: 'probe=hello', 'accept-language': 'ru' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ data: { cookie: 'hello', language: 'ru' } });
  });

  it('preserves safe request IDs, CORS and production security headers', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/bootstrap-probe',
      headers: { origin: 'https://client.example', 'x-request-id': 'request-123' },
    });
    expect(response.headers['x-request-id']).toBe('request-123');
    expect(response.headers['access-control-allow-origin']).toBe('https://client.example');
    expect(response.headers['content-security-policy']).toContain("default-src 'self'");
    expect(response.headers['content-security-policy']).not.toContain("'unsafe-eval'");
  });

  it('replaces invalid request IDs before echoing them', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/bootstrap-probe',
      headers: { 'x-request-id': 'invalid id with spaces' },
    });
    expect(response.headers['x-request-id']).toMatch(/^[a-f0-9-]{36}$/);
  });

  it('validates DTOs and removes unknown fields', async () => {
    const valid = await app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap-probe',
      payload: { name: 'test', unknown: 'removed' },
    });
    expect(valid.statusCode).toBe(201);
    expect(valid.json()).toEqual({ data: { name: 'test' } });
    const invalid = await app.inject({ method: 'POST', url: '/api/v1/bootstrap-probe', payload: { name: 42 } });
    expect(invalid.statusCode).toBe(400);
  });

  it('parses multipart uploads through the production plugin', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap-probe/multipart',
      headers: { 'content-type': 'multipart/form-data; boundary=bootstrap-boundary' },
      payload:
        '--bootstrap-boundary\r\nContent-Disposition: form-data; name="file"; filename="probe.txt"\r\n' +
        'Content-Type: text/plain\r\n\r\nhello\r\n--bootstrap-boundary--\r\n',
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({ data: { content: 'hello' } });
  });
});
