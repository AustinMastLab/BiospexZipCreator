// @ts-nocheck
import { S3Client, ListObjectsV2Command, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import archiver from 'archiver';
import fs from 'fs';
import path from 'path';

const s3 = new S3Client();
const sqs = new SQSClient({ region: 'us-east-2' });
const MAX_TMP_RAW_SIZE = 2000000000; // 2GB
const EFS_PATH = '/mnt/efs';

async function buildZipToTmp(bucket, files, zipKey) {
    const tmpZipPath = `/tmp/${path.basename(zipKey)}`;
    const output = fs.createWriteStream(tmpZipPath);
    const archive = archiver('zip', { zlib: { level: 9 } });

    archive.pipe(output);

    for (const file of files) {
        const { Body } = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: file.Key }));
        archive.append(Body, { name: path.basename(file.Key) });
    }

    await archive.finalize();
    await new Promise(resolve => output.on('close', resolve));

    const body = fs.createReadStream(tmpZipPath);
    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: zipKey, Body: body, ContentType: 'application/zip' }));
    fs.unlinkSync(tmpZipPath);
}

async function buildZipToEFS(bucket, files, efsZipPath) {
    const output = fs.createWriteStream(efsZipPath);
    const archive = archiver('zip', { zlib: { level: 9 } });

    archive.pipe(output);

    for (const file of files) {
        const { Body } = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: file.Key }));
        archive.append(Body, { name: path.basename(file.Key) });
    }

    await archive.finalize();
    await new Promise(resolve => output.on('close', resolve));
}

async function uploadFromEFStoS3(bucket, efsZipPath, zipKey) {
    const body = fs.createReadStream(efsZipPath);
    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: zipKey, Body: body, ContentType: 'application/zip' }));
}

export const handler = async (event) => {
    let messages = [];
    if (event.Records) {
        messages = event.Records.map(record => JSON.parse(record.body));
    } else if (typeof event === 'object') {
        messages = [event];
    } else {
        return;
    }

    const results = [];
    for (const message of messages) {
        const { processDir, s3Bucket, updatesQueueUrl, queueId, totalSize, fileCount, startIndex, endIndex } = message;

        if (!processDir || !s3Bucket || !updatesQueueUrl || !queueId || totalSize === undefined || fileCount === undefined) {
            results.push({ zipKey: null });
            continue;
        }

        const effectiveStartIndex = startIndex !== undefined ? startIndex : 0;
        const effectiveEndIndex = endIndex !== undefined ? endIndex : fileCount - 1;

        try {
            let allFiles = [];
            let continuationToken;
            do {
                const { Contents, NextContinuationToken } = await s3.send(new ListObjectsV2Command({
                    Bucket: s3Bucket,
                    Prefix: `scratch/${processDir}/`,
                    ContinuationToken: continuationToken,
                }));
                if (Contents) allFiles.push(...Contents);
                continuationToken = NextContinuationToken;
            } while (continuationToken);

            // Get the image slice
            let files = allFiles.filter(file => !file.Key.endsWith('/')).slice(effectiveStartIndex, effectiveEndIndex + 1);

            // Ensure the manifest CSV is included regardless of the slice/index
            const csvFile = allFiles.find(f => f.Key.toLowerCase().endsWith('.csv'));
            if (csvFile && !files.find(f => f.Key === csvFile.Key)) {
                files.push(csvFile);
            }

            if (files.length === 0) {
                results.push({ zipKey: null });
                continue;
            }

            const isPartial = startIndex !== undefined;
            const zipKey = isPartial
                ? `export/${processDir}_part${effectiveStartIndex}.zip`
                : `export/${processDir}.zip`;

            if (totalSize <= MAX_TMP_RAW_SIZE) {
                await buildZipToTmp(s3Bucket, files, zipKey);
            } else {
                const efsZipPath = path.join(EFS_PATH, `${processDir}_part${effectiveStartIndex}.zip`);
                await buildZipToEFS(s3Bucket, files, efsZipPath);
                await uploadFromEFStoS3(s3Bucket, efsZipPath, zipKey);
                fs.unlinkSync(efsZipPath);
            }

            const status = isPartial ? 'partial-zip-ready' : 'zip-ready';
            await sqs.send(new SendMessageCommand({
                QueueUrl: updatesQueueUrl,
                MessageBody: JSON.stringify({
                    queueId,
                    zipFileName: zipKey.split('/').pop(),
                    status: status,
                    function: 'BiospexZipCreator',
                    totalSize,
                    fileCount,
                    zipKey
                }),
            }));
            results.push({ zipKey });
        } catch (error) {
            console.error('ZIP failed:', error.message);
            try {
                await sqs.send(new SendMessageCommand({
                    QueueUrl: updatesQueueUrl,
                    MessageBody: JSON.stringify({
                        queueId,
                        status: 'zip-failed',
                        error: error.message,
                        function: 'BiospexZipCreator'
                    }),
                }));
            } catch (sendError) {
                console.error('Failed to send failure notification:', sendError.message);
            }
            results.push({ zipKey: null });
        }
    }
    return results;
};