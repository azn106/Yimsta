import { Module, type DynamicModule } from '@nestjs/common';
import { AuthController } from './modules/auth.controller.js';
import { CatalogController } from './modules/catalog.controller.js';
import { LyricsController } from './modules/lyrics.controller.js';
import { PipelineController } from './modules/pipeline.controller.js';
import { PlatformController } from './modules/platform.controller.js';
import { RoomsController } from './modules/rooms.controller.js';
import { KaraokeGateway } from './realtime/karaoke.gateway.js';
import { YIMSTA_CONTEXT, type YimstaContext } from './runtime/yimsta-context.js';

@Module({})
export class AppModule {
  static register(context: YimstaContext): DynamicModule {
    return {
      module: AppModule,
      controllers: [
        PlatformController,
        AuthController,
        CatalogController,
        LyricsController,
        PipelineController,
        RoomsController,
      ],
      providers: [
        {
          provide: YIMSTA_CONTEXT,
          useValue: context,
        },
        KaraokeGateway,
      ],
      exports: [YIMSTA_CONTEXT, KaraokeGateway],
    };
  }
}
