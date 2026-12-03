import { ConfigService } from '@nestjs/config';
import { PasswordService } from '@libs/auth/password.service';
import { UserSeedService } from './user-seed.service';

describe('administrator bootstrap input', () => {
  function fixture(password?: string) {
    const hashPassword = jest.fn().mockResolvedValue('test-hash');
    const config = new ConfigService({ admin: { email: 'seed@example.invalid', password } });
    return {
      service: new UserSeedService(config, { hashPassword } as unknown as PasswordService),
      hashPassword,
      config,
    };
  }
  it.each(['test', 'production'])(
    'does not require or generate a credential on an existing %s installation',
    async () => {
      const { service, config, hashPassword } = fixture();
      const read = jest.spyOn(config, 'getOrThrow');
      expect(await service.prepare(false)).toBeUndefined();
      expect(read).not.toHaveBeenCalled();
      expect(hashPassword).not.toHaveBeenCalled();
    },
  );
  it('rejects weak bootstrap input before hashing', async () => {
    const { service, hashPassword } = fixture('short');
    await expect(service.prepare(true)).rejects.toThrow('admin.passwordWeak');
    expect(hashPassword).not.toHaveBeenCalled();
  });
  it('passes only the prepared hash into the transaction', async () => {
    const { service } = fixture('Example-0ne!Synthetic');
    expect(await service.prepare(true)).toEqual({ email: 'seed@example.invalid', hash: 'test-hash' });
  });
});
