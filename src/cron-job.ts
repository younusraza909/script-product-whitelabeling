import "reflect-metadata";
import "dotenv/config";
import cron from "node-cron";
import { AppDataSource } from "./data-source";
import { FlyerProduct } from "./entities/flyer-products.entity";
import { IsNull } from "typeorm";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import OpenAI from "openai";
import { GoogleGenerativeAI } from "@google/generative-ai";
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
const EDIT_MODEL = process.env.OPENAI_IMAGE_EDIT_MODEL || "gpt-image-1";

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
const gemini = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || "");


function extFromBuffer(buf: Buffer) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8) return "jpg";
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50) return "png";
  if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49) return "webp";
  return "bin";
}

async function processProduct(product: FlyerProduct) {
  try {
    console.log(
      `[Processing] Product ${product.id}: ${product.name}`,
    );

    let editedBuffer: Buffer;
    let editedExt: string;

    if (IMAGE_SERVICE === "OPENAI" && openai) {
      console.log("EDIT_MODEL", EDIT_MODEL);

      // Sending JSON directly using post to bypass form-data constraints in .images.edit
      const editResponse = await openai.post("/images/edits", {
        body: {
          model: EDIT_MODEL,
          images: [{ image_url: product.imageUrl }],
          prompt: WHITELABEL_EDIT_PROMPT,
          size: "1024x1024",
          quality: "low",
        }
      }) as any;

      const b64 = editResponse.data?.[0]?.b64_json;
      if (!b64) throw new Error("OpenAI Edit response missing data");
      editedBuffer = Buffer.from(b64, "base64");
      editedExt = extFromBuffer(editedBuffer);
    } else {
      // Fetch image to use as inlineData because fileUri requires Google File API URI, not public URLs
      const imageFetch = await fetch(product.imageUrl);
      if (!imageFetch.ok) throw new Error(`Failed to fetch image: ${imageFetch.statusText}`);
      const imageBuffer = Buffer.from(await imageFetch.arrayBuffer());
      const base64Image = imageBuffer.toString("base64");

      const model = gemini.getGenerativeModel({
        model: GEMINI_MODEL,
        generationConfig: {
          // @ts-ignore - newer Gemini 3 fields
          responseModalities: ["TEXT", "IMAGE"],
        }
      });

      const result = await model.generateContent([
        {
          inlineData: {
            mimeType: "image/jpeg",
            data: base64Image,
          },
        },
        WHITELABEL_EDIT_PROMPT
      ]);
      const response = await result.response;

      const part = response.candidates?.[0]?.content?.parts?.find(
        (p) => (p as any).inlineData,
      );

      if (part && (part as any).inlineData) {
        editedBuffer = Buffer.from((part as any).inlineData.data, "base64");
        editedExt = (part as any).inlineData.mimeType.split("/")[1] || "png";
      } else {
        console.log("Response parts:", JSON.stringify(response.candidates?.[0]?.content?.parts));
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
