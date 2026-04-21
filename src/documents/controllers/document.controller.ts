import {
  BadRequestException,
  Controller,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { ConfigService } from "@nestjs/config";
import {
  DocumentService,
  DocumentUploadResult,
} from "../services/document.service";

interface MulterFile {
  originalname: string;
  mimetype: string;
  buffer: Buffer;
  size: number;
}

/**
 * POST /api/conversations/:conversationId/upload
 *
 * Accepts a .txt or .md file (max configured via DOCUMENT_MAX_BYTES).
 * Chunks it, fires extraction events per chunk, and returns a summary.
 */
@Controller("api/conversations/:conversationId")
export class DocumentController {
  private readonly maxBytes: number;

  constructor(config: ConfigService, private readonly docs: DocumentService) {
    this.maxBytes = config.getOrThrow<number>("DOCUMENT_MAX_BYTES");
  }

  @Post("upload")
  @UseInterceptors(FileInterceptor("file"))
  async upload(
    @Param("conversationId", ParseUUIDPipe) conversationId: string,
    @Query("userId", ParseUUIDPipe) userId: string,
    @UploadedFile() file: MulterFile | undefined
  ): Promise<DocumentUploadResult> {
    if (!file) {
      throw new BadRequestException('No file uploaded under field "file"');
    }
    if (file.size > this.maxBytes) {
      throw new BadRequestException(
        `File exceeds max size of ${this.maxBytes} bytes`
      );
    }
    const name = file.originalname.toLowerCase();
    if (!name.endsWith(".txt") && !name.endsWith(".md")) {
      throw new BadRequestException("Only .txt or .md files are supported");
    }

    const content = file.buffer.toString("utf-8");
    return this.docs.processUpload(
      userId,
      conversationId,
      file.originalname,
      content
    );
  }
}
