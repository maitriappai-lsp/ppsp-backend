// ---------------------------------------------------------------------------
// File storage abstraction: uploads a file buffer to Cloudflare R2 (an
// S3-compatible object store) when R2_* env vars are set, or falls back to
// local disk under backend/uploads/ otherwise (e.g. local development
// without R2 credentials configured). Local disk works fine for testing on
// your own machine, but doesn't survive a redeploy/restart on a host like
// Render -- R2 does, and its free tier (10GB, no egress fees, nothing
// deleted for inactivity) is what makes uploads actually persistent.
// ---------------------------------------------------------------------------
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const r2Configured = !!(
  process.env.R2_ACCOUNT_ID &&
  process.env.R2_ACCESS_KEY_ID &&
  process.env.R2_SECRET_ACCESS_KEY &&
  process.env.R2_BUCKET_NAME &&
  process.env.R2_PUBLIC_URL_BASE
);

let s3Client = null;
let PutObjectCommand = null;
let CopyObjectCommand = null;
let DeleteObjectCommand = null;
let HeadObjectCommand = null;
if (r2Configured) {
  // Only required when actually configured, so local-disk-only setups
  // don't need @aws-sdk/client-s3 installed at all.
  const sdk = require('@aws-sdk/client-s3');
  const { S3Client, PutObjectCommand: POC } = sdk;
  PutObjectCommand = POC;
  CopyObjectCommand = sdk.CopyObjectCommand;
  DeleteObjectCommand = sdk.DeleteObjectCommand;
  HeadObjectCommand = sdk.HeadObjectCommand;
  s3Client = new S3Client({
    region: 'auto',
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    },
  });
  console.log('File storage: Cloudflare R2 (persistent)');
} else {
  console.log('File storage: local disk (backend/uploads/) -- not persistent on hosts like Render');
}

function keyFor(originalName) {
  const unique = crypto.randomBytes(8).toString('hex');
  return `${Date.now()}-${unique}${path.extname(originalName)}`;
}

// Returns { storagePath, url }. For R2, url is the final public URL. For
// local disk, url is null -- the caller builds a full URL from the current
// request's host, since there's no fixed public address for a local file.
async function saveFile(file) {
  const key = keyFor(file.originalname);

  if (r2Configured) {
    await s3Client.send(
      new PutObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: key,
        Body: file.buffer,
        ContentType: file.mimetype,
      })
    );
    return {
      storagePath: key,
      url: `${process.env.R2_PUBLIC_URL_BASE.replace(/\/$/, '')}/${key}`,
    };
  }

  const dir = path.join(__dirname, '..', '..', 'uploads');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, key), file.buffer);
  return { storagePath: `/uploads/${key}`, url: null };
}

// ---- Renaming an uploaded file (R2 only) ------------------------------------
// The app uploads a file first (it gets the generated key above), then saves the
// uploads record. uploadNaming.js then gives the file its readable name by copying
// the object to the new key and deleting the old one -- done on the server, so
// apps already installed need no change.

// A key made by keyFor() above: 13-digit timestamp, 16 hex characters, extension.
const GENERATED_KEY = /^\d{13}-[0-9a-f]{16}\.[A-Za-z0-9]{1,10}$/;
const isGeneratedKey = (key) => GENERATED_KEY.test(String(key || ''));

const publicUrlFor = (key) => `${process.env.R2_PUBLIC_URL_BASE.replace(/\/$/, '')}/${encodeURIComponent(key)}`;

async function objectExists(key) {
  try {
    await s3Client.send(new HeadObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key }));
    return true;
  } catch (err) {
    if (err.name === 'NotFound' || err.$metadata?.httpStatusCode === 404) return false;
    throw err;
  }
}

// Copies `fromKey` to the first free name of the form `base.ext`, `base_2.ext`,
// `base_3.ext`, ... and returns the new key. The original is left in place.
async function copyToFreeKey(fromKey, base, ext) {
  for (let n = 1; n <= 200; n++) {
    const key = n === 1 ? `${base}${ext}` : `${base}_${n}${ext}`;
    if (await objectExists(key)) continue;
    await s3Client.send(
      new CopyObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        CopySource: `${process.env.R2_BUCKET_NAME}/${encodeURIComponent(fromKey)}`,
        Key: key,
      })
    );
    return key;
  }
  throw new Error(`No free file name for ${base}${ext}`);
}

async function deleteObject(key) {
  await s3Client.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key }));
}

module.exports = { saveFile, r2Configured, isGeneratedKey, publicUrlFor, copyToFreeKey, deleteObject };
