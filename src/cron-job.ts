import "reflect-metadata";
import "dotenv/config";
import cron from "node-cron";
import { AppDataSource } from "./data-source";
import { FlyerProduct } from "./entities/flyer-products.entity";
import { IsNull } from "typeorm";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import OpenAI from "openai";
import {
  GoogleGenAI,
  createPartFromUri,
  createUserContent,
} from "@google/genai";
import { logFailure, isCreditIssue } from "./utils/logger";
import { WHITELABEL_EDIT_PROMPT } from "./prompt";

// Configuration
const BATCH_SIZE = 5;
const MAX_RETRY_ROUNDS = 3;
const BATCH_WAIT_MINUTES = parseInt(process.env.BATCH_WAIT_MINUTES || "1", 10);
const S3_PREFIX = "testing-flyeralarm-whitelabel-images";
const IMAGE_SERVICE = (process.env.IMAGE_SERVICE || "GEMINI").toUpperCase();
const GEMINI_MODEL =
  process.env.GEMINI_IMAGE_MODEL || "gemini-3-pro-image-preview";
const GEMINI_IMAGE_SIZE = process.env.GEMINI_IMAGE_SIZE || "1K";
const GEMINI_ASPECT_RATIO = process.env.GEMINI_ASPECT_RATIO || "1:1";
const EDIT_MODEL = process.env.OPENAI_IMAGE_EDIT_MODEL || "gpt-image-1";
const GEMINI_JSON_ESCAPING_INSTRUCTION =
  "Ensure all string values in function call arguments are properly JSON-escaped";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// AWS S3 Setup
const s3 = new S3Client({
  region: process.env.AWS_REGION,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY || "",
    secretAccessKey: process.env.AWS_SECRET_KEY || "",
  },
});

// AI Clients
const openai =
  IMAGE_SERVICE === "OPENAI"
    ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
    : null;
const gemini = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || "" });

function extFromBuffer(buf: Buffer) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8) return "jpg";
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50) return "png";
  if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49) return "webp";
  return "bin";
}

function getMimeTypeFromUrl(url: string): string {
  const path = url.split("?")[0];
  const ext = path.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "jpg":
    case "jpeg":
    default:
      return "image/jpeg";
  }
}

async function processProduct(product: FlyerProduct) {
  try {
    console.log(`[Processing] Product ${product.id}: ${product.name}`);

    let editedBuffer: Buffer;
    let editedExt: string;

    if (IMAGE_SERVICE === "OPENAI" && openai) {
      console.log("EDIT_MODEL", EDIT_MODEL);

      // Sending JSON directly using post to bypass form-data constraints in .images.edit
      const editResponse = (await openai.post("/images/edits", {
        body: {
          model: EDIT_MODEL,
          images: [{ image_url: product.imageUrl }],
          prompt: WHITELABEL_EDIT_PROMPT,
          size: "1024x1024",
          quality: "low",
        },
      })) as any;

      const b64 = editResponse.data?.[0]?.b64_json;
      if (!b64) throw new Error("OpenAI Edit response missing data");
      editedBuffer = Buffer.from(b64, "base64");
      editedExt = extFromBuffer(editedBuffer);
    } else {
      const contents = createUserContent([
        `${WHITELABEL_EDIT_PROMPT}\n\n${GEMINI_JSON_ESCAPING_INSTRUCTION}`,
        createPartFromUri(product.imageUrl, getMimeTypeFromUrl(product.imageUrl)),
      ]);
      const result = await gemini.models.generateContent({
        model: GEMINI_MODEL,
        contents,
        config: {
          responseModalities: ["TEXT", "IMAGE"],
          imageConfig: {
            imageSize: GEMINI_IMAGE_SIZE,
            aspectRatio: GEMINI_ASPECT_RATIO,
          },
        },
      });

      let foundImage = false;
      for (const candidate of result.candidates || []) {
        if (candidate.content) {
          for (const part of candidate.content.parts || []) {
            if ((part as any).inlineData?.data) {
              const imageBase64 = part.inlineData.data;

              editedBuffer = Buffer.from(
                (part as any).inlineData.data,
                "base64",
              );
              editedExt =
                (part as any).inlineData.mimeType.split("/")[1] || "png";
              foundImage = true;
              break;
            }
          }
        }
        if (foundImage) break;
      }

      if (!foundImage) {
        console.log("Response candidates:", JSON.stringify(result.candidates));
        throw new Error("Gemini did not return image data");
      }
    }

    const s3Key = `${S3_PREFIX}/${product.flyer_product_id}.${editedExt}`;
    await s3.send(
      new PutObjectCommand({
        Bucket: process.env.AWS_BUCKET_NAME,
        Key: s3Key,
        Body: editedBuffer,
        ContentType: `image/${editedExt === "jpg" ? "jpeg" : editedExt}`,
        ACL: "public-read",
      }),
    );

    const s3Url = `https://${process.env.AWS_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com/${s3Key}`;

    // Update DB
    product.productWhiteLabelImage = s3Url;
    await AppDataSource.getRepository(FlyerProduct).save(product);

    console.log(`[Success] Product ${product.id} updated with ${s3Url}`);
    return { success: true };
  } catch (error) {
    if (isCreditIssue(error)) {
      console.error(`[Credit Issue] Product ${product.id}: Skipping retries.`);
      await logFailure(product.id, error, "direct_push_credit_issue");
      return { success: false, creditIssue: true };
    }
    const err = error instanceof Error ? error : new Error(String(error));
    console.error(`[Error] Product ${product.id}: ${err.message}`);
    return { success: false, error: err };
  }
}

async function runGenerationCycle(limit?: number) {
  try {
    if (!AppDataSource.isInitialized) await AppDataSource.initialize();

    const repo = AppDataSource.getRepository(FlyerProduct);
    const products = await repo.find({
      where: { productWhiteLabelImage: IsNull() },
      take: limit,
    });

    console.log(`Starting cycle for ${products.length} products.`);

    let toProcess = [...products];
    for (let round = 0; round <= MAX_RETRY_ROUNDS; round++) {
      if (toProcess.length === 0) break;

      console.log(`\n--- Round ${round} (${toProcess.length} products) ---`);
      const nextToProcess: FlyerProduct[] = [];

      // Process in small batches
      for (let i = 0; i < toProcess.length; i += BATCH_SIZE) {
        const batch = toProcess.slice(i, i + BATCH_SIZE);
        const results = await Promise.all(batch.map((p) => processProduct(p)));

        results.forEach((res, index) => {
          const product = batch[index];
          if (!res.success) {
            if (res.creditIssue || round === MAX_RETRY_ROUNDS) {
              if (!res.creditIssue) {
                logFailure(product.id, res.error, "max_retries_reached");
              }
            } else {
              nextToProcess.push(product);
            }
          }
        });

        // Wait between batches if more products remain in this round
        if (i + BATCH_SIZE < toProcess.length) {
          console.log(
            `[Batch Wait] Waiting ${BATCH_WAIT_MINUTES} minute(s) before next batch...`,
          );
          await sleep(BATCH_WAIT_MINUTES * 60 * 1000);
        }
      }
      toProcess = nextToProcess;
    }

    console.log("Cycle completed.");
  } catch (error) {
    console.error("Fatal error in generation cycle:", error);
  }
}

// CRON: Every 2 days at midnight
cron.schedule("0 0 */2 * *", () => {
  console.log("Running scheduled image generation...");
  runGenerationCycle();
});

// For testing: run with 10 products first if started with --test
if (process.argv.includes("--test")) {
  console.log("Running test cycle with 10 products...");
  runGenerationCycle(10);
} else if (process.argv.includes("--run-now")) {
  console.log("Running immediate full cycle...");
  runGenerationCycle();
} else {
  console.log("Cron job started. Waiting for schedule...");
}
