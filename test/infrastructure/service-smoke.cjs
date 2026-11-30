// @ts-check
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const nodemailer = require('nodemailer');
const { waitFor } = require('./environment.cjs');
const { httpJson } = require('./readiness.cjs');

/** Positive I/O only against this context's disposable S3 and SMTP catcher.
 * @param {Awaited<ReturnType<typeof import('./environment.cjs').createEnvironment>>} context
 */
async function verifyServices(context) {
  if (!context.containers.minio || !context.containers.mailpit) throw new Error('Full disposable fixture is required');
  const { config, runId } = context;
  const key = `m0-smoke/${runId}/${randomBytes(8).toString('hex')}.txt`;
  const body = `Disposable object ${runId}`;
  const s3 = new S3Client({
    endpoint: config.s3.endpoint,
    region: config.s3.region,
    forcePathStyle: true,
    credentials: { accessKeyId: config.s3.accessKey, secretAccessKey: config.s3.secretKey },
    requestHandler: { connectionTimeout: 3000, requestTimeout: 5000 },
  });
  let version;
  try {
    const uploaded = await s3.send(new PutObjectCommand({ Bucket: config.s3.bucket, Key: key, Body: body }));
    version = uploaded.VersionId;
    assert.ok(version, 'Disposable bucket versioning must be enabled');
    const downloaded = await s3.send(new GetObjectCommand({ Bucket: config.s3.bucket, Key: key, VersionId: version }));
    assert.equal(await downloaded.Body?.transformToString(), body);
  } finally {
    try {
      if (version) await s3.send(new DeleteObjectCommand({ Bucket: config.s3.bucket, Key: key, VersionId: version }));
    } finally {
      s3.destroy();
    }
  }
  const transport = nodemailer.createTransport({
    host: config.mailer.host,
    port: config.mailer.port,
    secure: config.mailer.secure,
    auth: { user: config.mailer.user, pass: config.mailer.pass },
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 5000,
  });
  const subject = `M0 disposable SMTP ${runId}`;
  try {
    await transport.sendMail({
      from: config.mailer.from,
      to: `${runId}@example.invalid`,
      subject,
      text: `Disposable message ${runId}`,
    });
  } finally {
    transport.close();
  }
  await waitFor(
    async (signal) => {
      const result = /** @type {{messages?: Array<{Subject: string}>}} */ (
        await httpJson(`http://127.0.0.1:${context.containers.mailpit.ports['8025']}/api/v1/messages`, signal)
      );
      assert.ok(
        result.messages?.some((message) => message.Subject === subject),
        "SMTP message must arrive in this run's Mailpit",
      );
    },
    'disposable SMTP delivery',
    20_000,
    context.signal,
  );
  console.log(`[${runId}] S3 versioned write/read/delete and SMTP delivery PASS`);
}

module.exports = { verifyServices };
