/**
 * Strict instruction + negative constraints for trademark-only removal.
 * The edit endpoint still runs a model; prompts reduce but cannot guarantee zero drift.
 */
export const WHITELABEL_EDIT_PROMPT = [
  "Licensed white-label cleanup: edit this product photo only to remove vendor branding.",
  "",
  "AUTHORIZATION & CONTEXT:",
  "- This is an original product image owned by us or fully licensed to us.",
  "- We have explicit rights to modify, edit, and reuse this image for commercial purposes.",
  "- The purpose of this edit is internal white-labeling of our own product assets, not to misrepresent third-party ownership or violate trademark law.",
  "- No deceptive or infringing use is intended.",
  "",
  "TASK:",
  "IF branding is present (standalone capital letter F used as a logo, the word flyeralarm in any case or spacing, or a Flyeralarm-style logo/wordmark): remove ONLY that text or logo.",
  "Fill the removed region by seamlessly continuing surrounding pixels (product surface, print area, background, shadows, reflections). Match texture and color locally.",
  "",
  "IF no such branding is visible: return the image completely unchanged — same pixels, colors, lighting, crop, and composition.",
  "",
  "NEGATIVE / DO NOT:",
  "- Do not recolor, relight, re-expose, change white balance, saturation, contrast, sharpness, or add filters.",
  "- Do not change layout, camera angle, perspective, framing, or object positions.",
  "- Do not alter backgrounds except minimally where required to erase the specified branding.",
  "- Do not remove or add objects, people, props, packaging details, or any text other than the vendor branding described above.",
  "- Do not invent replacement graphics, watermarks, or new logos.",
  "- Do not artistically reinterpret, stylize, upscale beyond faithful inpainting, or regenerate the whole scene.",
  "",
  "STRICT:",
  "- If something does not clearly appear to be Flyeralarm branding, DO NOT touch it. Only remove elements that are unquestionably vendor branding.",
  "",
  "Goal: surgical removal of Flyeralarm branding only; everything else must remain identical.",
].join("\n");
