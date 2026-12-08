import { NextResponse } from "next/server";
import { readCurrentConversation } from "@/lib/conversations/read";

export async function GET(request: Request) {
  try {
    return NextResponse.json(await readCurrentConversation(request));
  } catch (error) {
    const name = error instanceof Error ? error.name : "NonError";
    console.error("[conversations] unexpected error:", name);
    return NextResponse.json(
      { success: false, error: "INTERNAL_ERROR", message: "Something went wrong. Please try again." },
      { status: 500 },
    );
  }
}
