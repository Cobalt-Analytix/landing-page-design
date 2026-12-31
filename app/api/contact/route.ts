import { NextResponse } from "next/server";

import { getSql } from "@/lib/db";
import { rateLimit } from "@/lib/rate-limit";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const LIMITS = { name: 120, company: 160, email: 254, phone: 40, message: 4000 };

function field(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  return typeof value === "string" ? value.trim() : "";
}

// The client portal turns an enquiry into a prospect. Off unless both settings are present.
async function sendToPortal(enquiry: Record<string, string>): Promise<boolean> {
  const url = process.env.PORTAL_API_URL;
  const secret = process.env.ENQUIRY_SECRET;
  if (!url || !secret) return false;
  const res = await fetch(`${url.replace(/\/+$/, "")}/api/v1/enquiries`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-enquiry-secret": secret },
    body: JSON.stringify(enquiry),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`The portal refused the enquiry (HTTP ${res.status})`);
  return true;
}

export async function POST(request: Request) {
  const limited = await rateLimit(request, "contact", { limit: 5, windowSeconds: 3600 });
  if (limited) return limited;

  let body: unknown;

  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  if (typeof body !== "object" || body === null) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const record = body as Record<string, unknown>;

  // Honeypot: real visitors never fill this hidden field, so pretend success and store nothing.
  if (field(record, "website")) {
    return NextResponse.json({ ok: true });
  }

  const name = field(record, "name");
  const company = field(record, "company");
  const email = field(record, "email");
  const phone = field(record, "phone");
  const message = field(record, "message");

  if (!name || !company || !email || !message) {
    return NextResponse.json(
      { error: "Name, company, email, and a message are required." },
      { status: 400 }
    );
  }

  if (!EMAIL_PATTERN.test(email)) {
    return NextResponse.json(
      { error: "Enter a valid email so we can reply." },
      { status: 400 }
    );
  }

  if (
    name.length > LIMITS.name ||
    company.length > LIMITS.company ||
    email.length > LIMITS.email ||
    phone.length > LIMITS.phone ||
    message.length > LIMITS.message
  ) {
    return NextResponse.json(
      { error: "One of the fields is too long. Please shorten it and try again." },
      { status: 400 }
    );
  }

  // Our own copy and the portal's are tried separately: one failing must not lose the other.
  let kept = false;
  try {
    const sql = getSql();
    await sql`
      insert into contact_submissions (name, company, email, phone, message)
      values (${name}, ${company}, ${email}, ${phone || null}, ${message})
    `;
    kept = true;
  } catch (error) {
    console.error("Failed to record contact submission", error);
  }
  try {
    kept = (await sendToPortal({ name, company, email, phone, message })) || kept;
  } catch (error) {
    console.error("Failed to send the enquiry to the portal", error);
  }

  return kept
    ? NextResponse.json({ ok: true })
    : NextResponse.json({ error: "Something went wrong. Please try again." }, { status: 500 });
}
