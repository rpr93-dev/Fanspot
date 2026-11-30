import { NextRequest, NextResponse } from 'next/server'
import { createHmac, timingSafeEqual } from 'crypto'
import { spawn } from 'child_process'
import { chmodSync, copyFileSync, mkdirSync, readFileSync } from 'fs'
import path from 'path'

/**
 * POST /api/deploy — GitHub push webhook for the production auto-deploy.
 *
 * Both Fanspot mirrors (rpr93-dev/Fanspot and Khanna-Consulting/Fanspot) send
 * `push` events here. A push to `main` or `master` spawns `scripts/deploy.sh`
 * detached, which fetches that commit, builds, and restarts pm2 — a failed
 * build rolls back to the previously deployed commit.
 *
 * Requests are authenticated with the `DEPLOY_WEBHOOK_SECRET` HMAC (set in
 * `.env.local` and in each repo's webhook config). The route returns as soon as
 * the deploy is queued so GitHub gets its 2xx well inside the 10s timeout.
 */
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const REPOS = new Set(['rpr93-dev/Fanspot', 'Khanna-Consulting/Fanspot'])
const PROD_REFS = new Set(['refs/heads/main', 'refs/heads/master'])
const SHA_RE = /^[0-9a-f]{40}$/

function validSignature(raw: string, header: string, secret: string): boolean {
  const expected = `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`
  const got = Buffer.from(header)
  const want = Buffer.from(expected)
  return got.length === want.length && timingSafeEqual(got, want)
}

export async function GET() {
  let deployed: string | null = null
  try {
    deployed = readFileSync(path.join(process.cwd(), '.deploy', 'deployed'), 'utf8').trim() || null
  } catch {
    // no deploy recorded yet
  }
  return NextResponse.json({ ok: true, service: 'fanspot-deploy', deployed })
}

export async function POST(req: NextRequest) {
  const secret = process.env.DEPLOY_WEBHOOK_SECRET
  if (!secret) {
    return NextResponse.json({ error: 'deploy webhook not configured' }, { status: 503 })
  }

  const raw = await req.text()
  const signature = req.headers.get('x-hub-signature-256') ?? ''
  if (!validSignature(raw, signature, secret)) {
    return NextResponse.json({ error: 'invalid signature' }, { status: 401 })
  }

  const event = req.headers.get('x-github-event')
  if (event === 'ping') {
    return NextResponse.json({ ok: true, pong: true })
  }
  if (event !== 'push') {
    return NextResponse.json({ ok: true, ignored: `event:${event ?? 'none'}` })
  }

  let body: {
    ref?: string
    after?: string
    repository?: { full_name?: string }
  }
  try {
    body = JSON.parse(raw)
  } catch {
    return NextResponse.json({ error: 'invalid json' }, { status: 400 })
  }

  const repo = body.repository?.full_name ?? ''
  const ref = body.ref ?? ''
  const after = body.after ?? ''

  if (!REPOS.has(repo)) {
    return NextResponse.json({ ok: true, ignored: `repo:${repo}` })
  }
  if (!PROD_REFS.has(ref)) {
    return NextResponse.json({ ok: true, ignored: `ref:${ref}` })
  }
  if (!SHA_RE.test(after)) {
    return NextResponse.json({ error: 'invalid sha' }, { status: 400 })
  }

  // Run from a stable copy: the deploy checks out a new commit, which would
  // otherwise rewrite this script while bash is still reading it.
  const stateDir = path.join(process.cwd(), '.deploy')
  mkdirSync(stateDir, { recursive: true })
  const runner = path.join(stateDir, `deploy-${after.slice(0, 12)}.sh`)
  copyFileSync(path.join(process.cwd(), 'scripts', 'deploy.sh'), runner)
  chmodSync(runner, 0o755)

  // setsid -f reparents the deploy into its own session. PM2 kills the app's
  // process tree on restart, and a plain detached child would die before it
  // could record the deployed SHA.
  const child = spawn('/usr/bin/setsid', ['-f', runner, repo, after, ref], {
    cwd: process.cwd(),
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      PM2_HOME: process.env.PM2_HOME || '/home/kc-llm/.pm2',
    },
  })
  child.unref()

  return NextResponse.json({ ok: true, queued: after, repo, ref }, { status: 202 })
}
