import { NextRequest, NextResponse } from 'next/server';
import { checkAIConnection } from '@/lib/aiService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const status = await checkAIConnection();
    return NextResponse.json(status);
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        mode: 'none',
        error: (err as Error).message,
      },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const status = await checkAIConnection(body.apiKey);
    return NextResponse.json(status);
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        mode: 'none',
        error: (err as Error).message,
      },
      { status: 500 }
    );
  }
}
