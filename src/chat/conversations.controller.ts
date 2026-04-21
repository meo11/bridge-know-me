import {
  Body,
  Controller,
  Post,
  Query,
  ParseUUIDPipe,
} from '@nestjs/common';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { DatabaseService } from '../common/database.service';

class CreateConversationDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;
}

@Controller('api/conversations')
export class ConversationsController {
  constructor(private readonly db: DatabaseService) {}

  @Post()
  async create(
    @Query('userId', ParseUUIDPipe) userId: string,
    @Body() dto: CreateConversationDto,
  ): Promise<{ id: string; userId: string; title: string | null }> {
    return this.db.withUser(userId, async (client) => {
      const { rows } = await client.query<{ id: string; title: string | null }>(
        `INSERT INTO conversations (user_id, title)
         VALUES ($1, $2)
         RETURNING id, title`,
        [userId, dto.title ?? null],
      );
      return { id: rows[0].id, userId, title: rows[0].title };
    });
  }
}
