import { addAbortSignal, Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';
import slugify from 'slugify';
import { BadRequestException, Injectable, Logger, OnApplicationShutdown, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectS3, S3 } from 'nestjs-s3';
import {
  CompleteMultipartUploadCommandOutput,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  HeadObjectCommandOutput,
  GetBucketVersioningCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { Upload as MultipartUpload } from '@aws-sdk/lib-storage';

export interface UploadedFile {
  createReadStream: () => Readable;
  mimetype: string;
  filename: string;
}

import { IdType } from '@/interfaces/id.type';
import { FileType, FileFrom } from '@/enums';
import { UploadFileBody, IFileExtra } from '../../presentation';

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

slugify.extend({ '☢': 'radioactive' });
slugify.extend({ '!': '_exclmrk' });
slugify.extend({ й: 'y' });
slugify.extend({ Й: 'Y' });
slugify.extend({ ц: 'ts' });
slugify.extend({ Ц: 'TS' });
slugify.extend({ Ц: 'TS' });
slugify.extend({ ч: 'ch' });
slugify.extend({ Ч: 'CH' });
slugify.extend({ х: 'kh' });
slugify.extend({ Х: 'KH' });
slugify.extend({ ш: 'sh' });
slugify.extend({ Ш: 'SH' });
slugify.extend({ щ: 'shch' });
slugify.extend({ Щ: 'SHCH' });

@Injectable()
export class FileAdapter implements OnApplicationShutdown {
  private readonly logger = new Logger(FileAdapter.name);
  private readonly bucket: string;
  private destroyed = false;
  private readonly environment: string;

  constructor(
    private readonly configService: ConfigService,
    @InjectS3() public readonly s3: S3,
    @Optional() private readonly lifecycle?: RuntimeLifecycle,
  ) {
    lifecycle?.onForce(() => this.onApplicationShutdown());
    this.bucket = this.configService.getOrThrow<string>('s3.bucket');
    this.environment = this.configService.getOrThrow<string>('host.environment');
  }

  onApplicationShutdown(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.s3.destroy();
  }

  private signal(local?: AbortSignal): AbortSignal | undefined {
    const shutdown = this.lifecycle?.signal;
    const signal = shutdown && local ? AbortSignal.any([shutdown, local]) : (shutdown ?? local);
    signal?.throwIfAborted();
    return signal;
  }

  private observe(stream: Readable, signal?: AbortSignal): Readable {
    // Headers can arrive before a stalled body. The stream outlives send() and
    // remains a shutdown participant until end, close or an observed error.
    if (this.lifecycle) {
      const completed = () => finished(stream, { cleanup: true, writable: false });
      void this.lifecycle.track('s3.stream', completed).catch(() => stream.destroy());
    }
    if (signal) addAbortSignal(signal, stream);
    return stream;
  }

  private get uploadClient(): S3 {
    const lifecycle = this.lifecycle;
    if (!lifecycle) return this.s3;
    lifecycle.signal.throwIfAborted();
    // Upload.abort() can settle done() before the SDK has finished the actual I/O.
    // Forward cancellation and account for each public send() started by lib-storage.
    return new Proxy(this.s3, {
      get(target, key) {
        if (key !== 'send') return Reflect.get(target, key, target);
        return (command: Parameters<S3['send']>[0]) =>
          lifecycle.track('s3.upload', async () => {
            lifecycle.signal.throwIfAborted();
            return target.send(command, { abortSignal: lifecycle.signal });
          });
      },
    });
  }

  /**
   * Формирует путь к файлу для S3
   *
   * ВАЖНО: Этот метод транслитерирует имя файла для безопасного хранения в S3.
   * Оригинальное имя файла (включая кириллицу) сохраняется в БД для отображения пользователю.
   *
   * @param upload Параметры загрузки файла
   * @param userId ID пользователя
   * @returns Путь к файлу в формате 'environment/module/externalId/userId/slugifiedFileName'
   */
  getFilePath(userId: IdType, upload: IFileExtra): string {
    if (!upload || !upload.name || upload.name?.match(/\/|\.\./g) || !userId || !upload.module || !upload.externalId) {
      throw new BadRequestException('file.invalidUploadParameters');
    }
    const modulePath = upload.module.toLowerCase();
    const externalId = upload.externalId;
    // Транслитерируем имя файла для безопасности S3 (кириллица -> латиница)
    const file = slugify(upload.name ?? 'no-name-file', { replacement: '_', strict: false, locale: 'ru' });
    // Формируем путь к файлу
    return `${this.environment}/${modulePath}/${externalId}/${userId}/${file}`;
  }

  /**
   * Загрузка файла на S3
   *
   * @param userId ID пользователя
   * @param file Файл для загрузки
   * @param Key Ключ для файла в S3
   * @description Загружает файл на S3 с использованием Multipart Upload.
   * @returns {Promise<CompleteMultipartUploadCommandOutput>} Результат загрузки файла
   * @throws {Error} Если не удалось загрузить файл
   */
  async upload(
    userId: IdType,
    file: UploadedFile,
    Key: string,
    options: Partial<UploadFileBody> = {},
  ): Promise<CompleteMultipartUploadCommandOutput> {
    let source: Readable | undefined;
    try {
      this.lifecycle?.signal.throwIfAborted();
      source = this.observe(file.createReadStream(), this.lifecycle?.signal);
      const upload = new MultipartUpload({
        client: this.uploadClient,
        params: {
          Bucket: this.bucket,
          Body: source,
          Key,
          ContentType: file.mimetype,
          Metadata: {
            userId,
            type: options.type ?? FileType.OTHER,
            module: options.module ?? FileFrom.PUBLIC,
            externalId: options.externalId ?? NIL_UUID,
          },
        },
        queueSize: 4, // Number of parts to upload in parallel
        partSize: 5 * 1024 * 1024, // Minimum part size
      });
      return await upload.done();
    } catch (error) {
      this.logger.error('s3.uploadFileFailed');
      throw error;
    } finally {
      source?.destroy();
    }
  }

  /**
   * Загрузка буфера на S3
   *
   * @param buffer Buffer для загрузки
   * @param Key Ключ для файла в S3
   * @param contentType MIME тип файла
   * @returns {Promise<CompleteMultipartUploadCommandOutput>} Результат загрузки файла
   * @throws {Error} Если не удалось загрузить файл
   */
  async uploadBuffer(buffer: Buffer, Key: string, contentType: string): Promise<CompleteMultipartUploadCommandOutput> {
    try {
      const upload = new MultipartUpload({
        client: this.uploadClient,
        params: {
          Bucket: this.bucket,
          Body: buffer,
          Key,
          ContentType: contentType,
        },
        queueSize: 4,
        partSize: 5 * 1024 * 1024,
      });
      return await upload.done();
    } catch (error) {
      this.logger.error('s3.uploadBufferFailed');
      throw error;
    }
  }

  /**
   * Загрузка стрима на S3
   *
   * @param stream Readable stream для загрузки
   * @param Key Ключ для файла в S3
   * @param contentType MIME тип файла
   * @param metadata Дополнительные метаданные (опционально)
   * @returns {Promise<CompleteMultipartUploadCommandOutput>} Результат загрузки файла
   * @throws {Error} Если не удалось загрузить файл
   */
  async uploadStream(
    stream: Readable,
    Key: string,
    contentType: string,
    metadata?: Record<string, string>,
  ): Promise<CompleteMultipartUploadCommandOutput> {
    try {
      const upload = new MultipartUpload({
        client: this.uploadClient,
        params: {
          Bucket: this.bucket,
          Body: this.observe(stream, this.lifecycle?.signal),
          Key,
          ContentType: contentType,
          Metadata: metadata,
        },
        queueSize: 4,
        partSize: 5 * 1024 * 1024,
      });
      return await upload.done();
    } catch (error) {
      this.logger.error('s3.uploadStreamFailed');
      throw error;
    } finally {
      stream.destroy();
    }
  }

  /**
   * Получение метаданных файла из S3
   *
   * @param path Путь для файла
   * @param VersionId Версия файла в S3
   * @returns {Promise<HeadObjectCommandOutput>} Метаданные файла
   * @throws {Error} Если не удалось получить метаданные файла
   */
  async head(path: string, VersionId?: string): Promise<HeadObjectCommandOutput> {
    return this.s3.send(
      new HeadObjectCommand({
        Bucket: this.bucket,
        Key: path,
        VersionId,
      }),
      { abortSignal: this.signal() },
    );
  }

  /**
   * Выгрузка файла с S3
   *
   * @param path Путь для файла
   * @param VersionId Версия файла в S3
   */
  async download(path: string, VersionId?: string, abortSignal?: AbortSignal) {
    const signal = this.signal(abortSignal);
    const response = await this.s3.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: path,
        VersionId,
      }),
      { abortSignal: signal },
    );
    if (response.Body instanceof Readable) this.observe(response.Body, signal);
    return response;
  }

  /**
   * Удаление файла с S3
   *
   * @param path Путь для файла
   * @param VersionId Версия файла в S3
   */
  async delete(path: string, VersionId?: string, abortSignal?: AbortSignal) {
    return this.s3.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: path,
        VersionId,
      }),
      { abortSignal: this.signal(abortSignal) },
    );
  }

  async createObjectOnce(key: string, body: Buffer, contentType: string) {
    return this.s3.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType, IfNoneMatch: '*' }),
      { abortSignal: this.signal(AbortSignal.timeout(10_000)) },
    );
  }

  async bucketVersioning() {
    return (
      await this.s3.send(new GetBucketVersioningCommand({ Bucket: this.bucket }), {
        abortSignal: this.signal(AbortSignal.timeout(10_000)),
      })
    ).Status;
  }

  async listObjectVersions(prefix: string, keyMarker?: string, versionMarker?: string) {
    return this.s3.send(
      new ListObjectVersionsCommand({
        Bucket: this.bucket,
        Prefix: prefix,
        KeyMarker: keyMarker,
        VersionIdMarker: versionMarker,
        MaxKeys: 100,
      }),
      { abortSignal: this.signal(AbortSignal.timeout(10_000)) },
    );
  }

  /**
   * Стрим в буффер
   *
   * @param stream Readable - объект
   * @returns Promise<Buffer>
   */
  static async streamToBuffer(stream: Readable): Promise<Buffer> {
    const buffer: Uint8Array[] = [];

    return new Promise((resolve, reject) =>
      stream
        .on('error', (error) => reject(error))
        .on('data', (data: Uint8Array) => buffer.push(data))
        .on('end', () => resolve(Buffer.concat(buffer))),
    );
  }
}
