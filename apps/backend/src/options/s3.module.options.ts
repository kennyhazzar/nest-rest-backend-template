import { Agent } from 'node:https';
import { ConfigService } from '@nestjs/config';
import { S3ModuleOptions } from 'nestjs-s3';
import { caBundle, dnsHost, verifyIdentity } from '@libs/common/tls-material.cjs';

export function readS3Configuration(config: ConfigService) {
  const production = config.getOrThrow('host.environment') === 'production';
  const required = (key: string) => {
    const value = config.get<unknown>('s3.' + key);
    if (typeof value !== 'string' || !value.trim()) throw new Error('s3.configurationInvalid');
    return value;
  };
  const endpoint = required('endpoint');
  // Validate the literal origin before URL parsing can remove dot segments or normalize a numeric host.
  const parts = /^(https?):\/\/([a-z0-9.-]+)(?::([1-9]\d{0,4}))?\/?$/.exec(endpoint);
  const caFile = config.get<string>('s3.caFile');
  if (
    !parts ||
    (parts[3] && Number(parts[3]) > 65535) ||
    (parts[1] !== 'https' && (production || caFile !== undefined))
  )
    throw new Error('s3.endpointInvalid');
  const url = new URL(endpoint);
  if (parts[2] !== url.hostname) throw new Error('s3.endpointInvalid');
  const bucket = required('bucket');
  const forcePathStyle = config.getOrThrow<boolean>('s3.forcePathStyle');
  if (typeof forcePathStyle !== 'boolean') throw new Error('s3.configurationInvalid');
  if (production) {
    dnsHost(url.hostname);
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) || bucket.includes('..'))
      throw new Error('s3.bucketInvalid');
  }
  return {
    endpoint,
    bucket,
    forcePathStyle,
    hostname: url.hostname,
    https: url.protocol === 'https:',
    ca: caFile === undefined ? undefined : caBundle(caFile),
    region: required('region'),
    credentials: { accessKeyId: required('accessKey'), secretAccessKey: required('secretKey') },
  };
}

export const S3ModuleFuncOptions = (configService: ConfigService): S3ModuleOptions => {
  const { endpoint, region, credentials, forcePathStyle, https, hostname, bucket, ca } =
    readS3Configuration(configService);
  // Let Node derive SNI from each request, including virtual-hosted bucket requests.
  const httpsAgent = https
    ? new Agent({
        keepAlive: true,
        maxSockets: 50,
        minVersion: 'TLSv1.2',
        rejectUnauthorized: true,
        ca,
        checkServerIdentity(host, peer) {
          if (host !== hostname && (forcePathStyle || host !== bucket + '.' + hostname))
            return new Error('s3.unexpectedHost');
          return verifyIdentity(host, peer);
        },
      })
    : undefined;
  return {
    config: {
      credentials,
      region,
      endpoint,
      forcePathStyle,
      requestHandler: httpsAgent ? { httpsAgent } : undefined,
    },
  };
};
