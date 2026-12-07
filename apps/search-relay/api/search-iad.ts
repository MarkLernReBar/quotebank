import { createVercelRegionalHandler } from "./_handler.mjs";

export const runtime = "nodejs";
export const preferredRegion = ["iad1"];
export const maxDuration = 20;
export const POST = createVercelRegionalHandler("iad1");
