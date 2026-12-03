import { ConfigService } from '@nestjs/config';
import { operatorConnection } from '@/modules/mail/infrastructure/operator-cli';

describe('Operator endpoint authority', () => {
  const endpoint = 'postgresql://individual@127.0.0.1:5433/owned';
  const config = (uri?: string) =>
    new ConfigService({ database: { host: '127.0.0.1', port: 5433, db: 'owned', username: 'app', uri } });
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
});
