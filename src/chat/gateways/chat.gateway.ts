import { Logger, UseFilters, UsePipes, ValidationPipe } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  WsException,
} from '@nestjs/websockets';
import { BaseWsExceptionFilter } from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { validate as isUuid } from 'uuid';
import { ChatSendDto } from '../dto/chat-send.dto';
import { StreamService, StreamEvent } from '../stream.service';

/**
 * WebSocket gateway for the chat flow.
 *
 * Auth: userId is read from handshake query params (`?userId=...`).
 * Per the spec, simple query-param auth is intentional — no JWT.
 *
 * Events:
 *   client → server: `chat:send`  (payload: ChatSendDto)
 *   server → client: `chat:chunk` (streaming tokens)
 *   server → client: `chat:complete` (final message id + full content)
 *   server → client: `chat:error` (validation or runtime errors)
 */
@WebSocketGateway({
  cors: { origin: '*' },
  transports: ['websocket'],
})
@UseFilters(new BaseWsExceptionFilter())
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(ChatGateway.name);

  @WebSocketServer()
  server!: Server;

  constructor(private readonly stream: StreamService) {}

  handleConnection(socket: Socket): void {
    const userId = this.readUserId(socket);
    if (!userId) {
      this.logger.warn(`Rejecting socket ${socket.id}: missing/invalid userId`);
      socket.emit('chat:error', {
        error: 'userId query param is required and must be a UUID',
      });
      socket.disconnect(true);
      return;
    }
    socket.data.userId = userId;
    this.logger.log(`Socket ${socket.id} connected for user ${userId}`);
  }

  handleDisconnect(socket: Socket): void {
    this.logger.log(`Socket ${socket.id} disconnected`);
  }

  @SubscribeMessage('chat:send')
  @UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }))
  async onChatSend(
    @ConnectedSocket() socket: Socket,
    @MessageBody() payload: ChatSendDto,
  ): Promise<void> {
    const userId = socket.data.userId as string | undefined;
    if (!userId) {
      throw new WsException('Not authenticated');
    }

    try {
      await this.stream.streamResponse(
        {
          userId,
          conversationId: payload.conversationId,
          requestId: payload.requestId,
          content: payload.content,
        },
        (event: StreamEvent) => {
          if (event.type === 'chunk') {
            socket.emit('chat:chunk', {
              requestId: event.requestId,
              content: event.content,
            });
          } else {
            socket.emit('chat:complete', {
              requestId: event.requestId,
              messageId: event.messageId,
              content: event.fullContent,
            });
          }
        },
      );
    } catch (err) {
      this.logger.error(
        `chat:send failed for ${userId}: ${(err as Error).message}`,
        (err as Error).stack,
      );
      socket.emit('chat:error', {
        requestId: payload.requestId,
        error: (err as Error).message,
      });
    }
  }

  private readUserId(socket: Socket): string | null {
    const fromQuery = socket.handshake.query.userId;
    const userId = Array.isArray(fromQuery) ? fromQuery[0] : fromQuery;
    if (typeof userId !== 'string' || !isUuid(userId)) return null;
    return userId;
  }
}
