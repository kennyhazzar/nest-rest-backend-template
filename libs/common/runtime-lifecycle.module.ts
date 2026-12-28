import { DynamicModule, Global, Module } from '@nestjs/common';
import { RuntimeLifecycle } from './runtime-lifecycle';

@Global()
@Module({})
export class RuntimeLifecycleModule {
  static register(owner: RuntimeLifecycle): DynamicModule {
    return {
      module: RuntimeLifecycleModule,
      providers: [{ provide: RuntimeLifecycle, useValue: owner }],
      exports: [RuntimeLifecycle],
    };
  }
}
