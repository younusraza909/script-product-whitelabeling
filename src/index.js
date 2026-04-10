import "dotenv/config";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import OpenAI from "openai";
import { toFile } from "openai/uploads";

import { WHITELABEL_EDIT_PROMPT } from "./prompt.js";
import { TEST_IMAGE_URLS } from "./urls.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.join(__dirname, "..");

/** gpt-image-1: png, webp, or jpg each under 25MB (OpenAI docs). */
const OPENAI_IMAGE_EDIT_MAX_BYTES = 25 * 1024 * 1024;

const S3_PREFIX = "testing-flyeralarm-whitelabel-images";
const OUTPUT_ROOT = path.join(PROJECT_ROOT, "output", "comparisons");
const EDIT_MODEL = process.env.OPENAI_IMAGE_EDIT_MODEL || "gpt-image-1";

function stemFromUrl(url) {
  const base = path.basename(new URL(url).pathname);
  return base.replace(/\.[^.]+$/, "") || "image";
}

function originalFilenameFromUrl(url) {
  return path.basename(new URL(url).pathname) || "original.jpg";
}

function extFromBuffer(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8) return "jpg";
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50) return "png";
  if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49) return "webp";
  return "bin";
}

function requireEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

function s3Client() {
  return new S3Client({
    region: requireEnv("AWS_REGION"),
    credentials: {
      accessKeyId:
        process.env.AWS_ACCESS_KEY || process.env.AWS_ACCESS_KEY_ID || "",
      secretAccessKey:
        process.env.AWS_SECRET_KEY || process.env.AWS_SECRET_ACCESS_KEY || "",
    },
  });
}

async function fetchImageBuffer(url) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  const arrayBuffer = await res.arrayBuffer();
  return {
    buffer: Buffer.from(arrayBuffer),
    contentType: res.headers.get("content-type") || "image/jpeg",
  };
}

function comparisonHtml({ originalName, editedName, rightPanelHtml }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <title>Original vs edited</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 16px; }
    h1 { font-size: 1rem; font-weight: 600; margin-bottom: 12px; }
    .row { display: flex; flex-wrap: wrap; gap: 16px; align-items: flex-start; }
    figure { margin: 0; }
    figcaption { margin-bottom: 8px; font-size: 0.875rem; color: #444; }
    img { max-width: min(48vw, 720px); height: auto; vertical-align: top; border: 1px solid #ddd; }
    .panel { min-width: 200px; max-width: min(48vw, 720px); }
  </style>
</head>
<body>
  <h1>Comparison</h1>
  <div class="row">
    <figure>
      <figcaption>Original</figcaption>
      <img src="${originalName}" alt="Original"/>
    </figure>
    <div class="panel">
      ${rightPanelHtml}
    </div>
  </div>
</body>
</html>`;
}

async function main() {
  requireEnv("OPENAI_API_KEY");
  const bucket = requireEnv("AWS_BUCKET_NAME");
  const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  const s3 = s3Client();

  await mkdir(OUTPUT_ROOT, { recursive: true });

  const totalStart = performance.now();
  const indexRows = [];

  for (let i = 0; i < TEST_IMAGE_URLS.length; i++) {
    const url = TEST_IMAGE_URLS[i];
    const stem = stemFromUrl(url);
    const origName = originalFilenameFromUrl(url);
    const dir = path.join(OUTPUT_ROOT, stem);
    const perStart = performance.now();

    console.log(`[${i + 1}/${TEST_IMAGE_URLS.length}] ${url}`);

    try {
      await mkdir(dir, { recursive: true });
      const { buffer, contentType } = await fetchImageBuffer(url);
      const originalPath = path.join(dir, origName);
      await writeFile(originalPath, buffer);

      const sizeBytes = buffer.byteLength;
      if (sizeBytes > OPENAI_IMAGE_EDIT_MAX_BYTES) {
        const mb = (sizeBytes / (1024 * 1024)).toFixed(2);
        const limitMb = (OPENAI_IMAGE_EDIT_MAX_BYTES / (1024 * 1024)).toFixed(0);
        console.warn(
          `  SKIP: image is ${mb} MB; OpenAI image edit allows up to ${limitMb} MB per file. Not calling the API — handle this one manually.`,
        );
        const right = `<figcaption>Edited</figcaption><p style="max-width:42ch;line-height:1.5">Skipped: file exceeds OpenAI Image Edit API size limit (${limitMb} MB). Original saved as <code>${origName}</code>. Process manually.</p>`;
        await writeFile(
          path.join(dir, "comparison.html"),
          comparisonHtml({
            originalName: origName,
            editedName: "",
            rightPanelHtml: right,
          }),
        );
        indexRows.push(
          `<tr><td>${stem}</td><td>skipped (size)</td><td><a href="${stem}/comparison.html">view</a></td></tr>`,
        );
        console.log(
          `  Done in ${((performance.now() - perStart) / 1000).toFixed(2)}s (no API call)`,
        );
        continue;
      }

      const uploadable = await toFile(buffer, origName, {
        type: contentType.split(";")[0].trim() || "image/jpeg",
      });

      const editResponse = await openai.images.edit({
        model: EDIT_MODEL,
        image: uploadable,
        prompt: WHITELABEL_EDIT_PROMPT,
        size: "auto",
        quality: "high",
      });

      const b64 = editResponse.data?.[0]?.b64_json;
      if (!b64) {
        throw new Error("Edit response missing data[0].b64_json");
      }
      const editedBuffer = Buffer.from(b64, "base64");
      const editedExt = extFromBuffer(editedBuffer);
      const editedFile = `edited.${editedExt}`;
      await writeFile(path.join(dir, editedFile), editedBuffer);

      const mime =
        editedExt === "jpg"
          ? "image/jpeg"
          : editedExt === "png"
            ? "image/png"
            : editedExt === "webp"
              ? "image/webp"
              : "application/octet-stream";

      const s3Key = `${S3_PREFIX}/${stem}.${editedExt}`;
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: s3Key,
          Body: editedBuffer,
          ContentType: mime,
        }),
      );
      console.log(`  Uploaded s3://${bucket}/${s3Key}`);

      const right = `<figure style="margin:0"><figcaption>Edited</figcaption><img src="${editedFile}" alt="Edited"/></figure>`;
      await writeFile(
        path.join(dir, "comparison.html"),
        comparisonHtml({
          originalName: origName,
          editedName: editedFile,
          rightPanelHtml: right,
        }),
      );

      indexRows.push(
        `<tr><td>${stem}</td><td>ok</td><td><a href="${stem}/comparison.html">view</a></td></tr>`,
      );
      console.log(
        `  Done in ${((performance.now() - perStart) / 1000).toFixed(2)}s`,
      );
    } catch (err) {
      console.error(`  ERROR: ${err.message}`);
      indexRows.push(
        `<tr><td>${stem}</td><td>error</td><td>${String(err.message).replace(/</g, "&lt;")}</td></tr>`,
      );
    }
  }

  const indexHtml = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"/><title>All comparisons</title>
<style>body{font-family:system-ui,sans-serif;margin:24px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:8px;text-align:left}</style>
</head><body><h1>White-label run</h1><table><thead><tr><th>Image</th><th>Status</th><th></th></tr></thead><tbody>${indexRows.join("")}</tbody></table></body></html>`;
  await writeFile(path.join(OUTPUT_ROOT, "index.html"), indexHtml);

  const totalSec = (performance.now() - totalStart) / 1000;
  console.log(`\nTotal execution time: ${totalSec.toFixed(2)}s`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
