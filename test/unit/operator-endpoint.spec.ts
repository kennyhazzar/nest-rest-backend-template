import { ConfigService } from '@nestjs/config';
import { operatorConnection } from '@/modules/mail/infrastructure/operator-cli';

describe('Operator endpoint authority', () => {
  const endpoint = 'postgresql://individual:synthetic@127.0.0.1:5433/owned';
  const config = (uri?: string) =>
    new ConfigService({
      host: { environment: 'test' },
      database: { host: '127.0.0.1', port: 5433, db: 'owned', username: 'app', uri },
    });
  it.each([undefined, endpoint, 'postgresql://other@127.0.0.1:6543/elsewhere', 'invalid historical field'])(
    'resolves the structured runtime endpoint and service login regardless of optional uri',
    (uri) => {
      const resolved = operatorConnection(config(uri), endpoint);
      expect(resolved.serviceAccount).toBe('app');
      expect([resolved.client.host, resolved.client.port, resolved.client.database, resolved.client.user]).toEqual([
        '127.0.0.1',
        5433,
        'owned',
        'individual',
      ]);
    },
  );
  it.each([
    endpoint.replace('127.0.0.1', 'localhost'),
    endpoint.replace('5433', '5434'),
    endpoint.replace('owned', 'wrong'),
    endpoint.replace('postgresql', 'http'),
    endpoint + '?host=localhost',
    endpoint + '?port=5434',
  ])('rejects a different endpoint before opening a socket', (dsn) => {
    expect(() => operatorConnection(config(dsn), dsn)).toThrow('delivery.operator_database_mismatch');
  });
  it.each([endpoint.replace('individual', 'app'), endpoint + '?user=app', endpoint + '?user=another'])(
    'requires the named individual login that PostgreSQL will actually receive',
    (dsn) => {
      expect(() => operatorConnection(config('postgresql://other@127.0.0.1:5433/owned'), dsn)).toThrow(
        'delivery.operator_forbidden',
      );
    },
  );
  it.each([
    endpoint + '?',
    endpoint + '#',
    endpoint + '?sslmode=disable',
    endpoint + '#fragment',
    endpoint + '/extra',
    endpoint.replace('/owned', '/other/../owned'),
    endpoint.replace('/owned', '/%2e%2e/owned'),
    endpoint.replace('/owned', '/%252fowned'),
    endpoint.replace('/owned', '/own%00ed'),
    endpoint.replace('/owned', '/own\\ed'),
    endpoint.replace('individual', 'indiv%idual'),
    endpoint.replace('individual', 'indiv%09idual'),
    endpoint.replace(':synthetic', ''),
    endpoint.replace(':synthetic', ':'),
    endpoint.replace('individual', 'indiv@idual'),
    endpoint.replace('5433', '05433'),
  ])('rejects malformed or ambiguous URI components without including the DSN in an error', (dsn) => {
    expect(() => operatorConnection(config(), dsn)).toThrow(/^delivery\.operator_database_mismatch$/);
  });

  it('uses the deployment TLS policy, rejects every service login and decodes each field once', () => {
    const fixture = (ssl = true) =>
      new ConfigService({
        host: { environment: 'production' },
        database: { host: 'database.example.test', port: 5432, db: 'owned', username: 'app', ssl },
        operator: { serviceLogins: ['app', 'auth', 'installer', 'migrator'] },
      });
    const settings = fixture();
    const personal = 'postgresql://individ%75al:syn%40the%3Atic@database.example.test/owned';
    const { client } = operatorConnection(settings, personal);
    expect(client.ssl).toMatchObject({ rejectUnauthorized: true, servername: 'database.example.test' });
    expect(client.user).toBe('individual');
    expect(client.password === 'syn@the:tic').toBe(true);
    for (const role of ['app', 'auth', 'installer', 'migrator']) {
      expect(() => operatorConnection(settings, personal.replace('individ%75al', role))).toThrow(
        'delivery.operator_forbidden',
      );
    }
    expect(() => operatorConnection(fixture(false), personal)).toThrow('DATABASE_CONFIG_INVALID');
  });
});
