import { NextResponse } from "next/server";
import { leadErrorBody, LEAD_ERROR_STATUS, saveChatLead } from "@/lib/leads/http";

const ALLOW_POST = { Allow: "POST" };

function methodNotAllowed() {
  return NextResponse.json(leadErrorBody("METHOD_NOT_ALLOWED"), {
    status: LEAD_ERROR_STATUS.METHOD_NOT_ALLOWED,
    headers: ALLOW_POST,
  });
}

export function GET() {
  return methodNotAllowed();
}

export function PUT() {
  return methodNotAllowed();
}

export function PATCH() {
  return methodNotAllowed();
}

export function DELETE() {
  return methodNotAllowed();
}

export function HEAD() {
  return methodNotAllowed();
}

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: ALLOW_POST });
}

export function POST(request: Request) {
  return saveChatLead(request);
}
