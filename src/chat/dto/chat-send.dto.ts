import { IsString, IsUUID, MaxLength, MinLength } from 'class-validator';

export class ChatSendDto {
  @IsUUID()
  conversationId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  content!: string;

  @IsUUID()
  requestId!: string;
}
