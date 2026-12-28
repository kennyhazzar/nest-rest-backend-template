import { Logger } from '@nestjs/common';
import { CommandHandler, EventBus, ICommandHandler } from '@nestjs/cqrs';
import { AuthGatewayPort } from '../../domain/services/auth-gateway.port';
import { UserLogoutCommand } from '../commands';
import { UserLoggedOutEvent } from '../events/auth.events';

@CommandHandler(UserLogoutCommand)
export class UserLogoutHandler implements ICommandHandler<UserLogoutCommand> {
  private readonly logger = new Logger(UserLogoutHandler.name);

  constructor(
    private readonly authGateway: AuthGatewayPort,
    private readonly eventBus: EventBus,
  ) {}

  async execute(command: UserLogoutCommand): Promise<{ success: boolean; message: string }> {
    const result = await this.authGateway.logout({ refreshToken: command.refreshToken }, command.context);
    this.eventBus.publish(new UserLoggedOutEvent(result.success));
    this.logger.log(`User logout processed: success=${result.success}`);

    return {
      success: result.success,
      message: result.success ? 'user.auth.logout.success' : 'user.auth.logout.failed',
    };
  }
}
