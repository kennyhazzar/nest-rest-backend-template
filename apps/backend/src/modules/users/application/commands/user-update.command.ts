import { Command } from '@nestjs/cqrs';

import { IdType } from '@/interfaces/id.type';
import { UserDto } from '../../presentation/dtos';
import type { UserUpdatePayload } from '../../domain/repositories/user.filter';

export class UserUpdateCommand extends Command<UserDto> {
  constructor(
    public readonly userId: IdType,
    public readonly payload: UserUpdatePayload,
  ) {
    super();
  }
}
