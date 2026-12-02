import { NextResponse } from "next/server";
import { getConfig, setConfig } from "@/lib/health/healthScheduler.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

export async function GET() {
  return NextResponse.json({ ok: true, config: getConfig() }, { headers: CORS_HEADERS });
}

export async function POST(request) {
  try {
    const body = await request.json();
    const allowed = ["intervalMs", "probeN", "probeTimeoutMs", "probePrompt"];
    const patch = {};
    for (const k of allowed) {
      if (body[k] !== undefined) patch[k] = body[k];
    }
    setConfig(patch);
    return NextResponse.json({ ok: true, config: getConfig() }, { headers: CORS_HEADERS });
  } catch (error) {
    console.error("[API] health POST error:", error);
    return NextResponse.json({ error: "Failed to update health config" }, { status: 500 }, { headers: CORS_HEADERS });
  }
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}
