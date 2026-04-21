import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { AppConfig, validateConfig } from './config/app-config';
import { DatabaseService } from './common/database.service';
import { EmbeddingService } from './embeddings/services/embedding.service';
import { SemanticSearchService } from './memory/services/semantic-search.service';
import { ContextAssemblyService } from './memory/services/context-assembly.service';
import { EntityService } from './entities/services/entity.service';
import { ExtractionGraph } from './extraction/graph/extraction.graph';
import { ExtractionListener } from './extraction/graph/extraction.listener';
import { StreamService } from './chat/stream.service';
import { ChatGateway } from './chat/gateways/chat.gateway';
import { ConversationsController } from './chat/conversations.controller';
import { DocumentController } from './documents/controllers/document.controller';
import { DocumentService } from './documents/services/document.service';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateConfig,
      cache: true,
    }),
    EventEmitterModule.forRoot({
      wildcard: false,
      delimiter: '.',
      maxListeners: 20,
      ignoreErrors: false,
    }),
  ],
  controllers: [ConversationsController, DocumentController],
  providers: [
    DatabaseService,
    EmbeddingService,
    SemanticSearchService,
    ContextAssemblyService,
    EntityService,
    ExtractionGraph,
    ExtractionListener,
    StreamService,
    ChatGateway,
    DocumentService,
  ],
})
export class AppModule {
  constructor() {
    // Silence unused-import lint for AppConfig — it's referenced via
    // the class metadata consumed by validateConfig.
    void AppConfig;
  }
}
