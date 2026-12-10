import { and, asc, eq, sql } from 'drizzle-orm'
import { Elysia, t } from 'elysia'
import {
  CONSENSUS_PLAYERS_2026,
  CURRENT_DRAFT_YEAR,
  getFirstRoundTeams,
} from '../config/draft-data.js'
import { getDB } from '../db/index.js'
import {
  apps,
  draftablePlayers,
  draftHistoricalWinners,
  draftMockState,
  draftPicks,
  draftSettings,
  officialDraftResults,
} from '../db/schema.js'
import { authGuard } from '../guards/auth-guard.js'
import { getClerkProfile, isAdminUserId } from '../lib/clerk-email.js'
import { UsersModel } from '../models/users.model.js'
import {
  adminDashboardPage,
  adminPickRow,
  type HistoricalWinner,
  historicalWinnersFragment,
  type OfficialPick,
  officialPicksEditorFragment,
} from '../views/admin-templates.js'
import type { Pick } from '../views/templates.js'

const usersModel = new UsersModel()

// ─── Admin auth ──────────────────────────────────────────────────────────────

function getAdminEmails(): string[] {
  return (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function parseYear(param: string | undefined): number | null {
  if (param == null) {
    return null
  }
  const y = Number(param)
  return Number.isInteger(y) && y >= 2020 && y <= 2040 ? y : null
}

async function getApp() {
  const db = getDB()
  const result = await db.select().from(apps).where(eq(apps.slug, 'nfl-draft')).limit(1)
  return result[0] ?? null
}

async function getDraftStarted(appId: number, year: number): Promise<boolean> {
  const db = getDB()
  const row = await db
    .select()
    .from(draftSettings)
    .where(and(eq(draftSettings.appId, appId), eq(draftSettings.year, year)))
    .limit(1)
  return row[0]?.draftStartedAt != null
}

async function getOfficialPicks(appId: number, year: number): Promise<OfficialPick[]> {
  const db = getDB()
  const rows = await db
    .select()
    .from(officialDraftResults)
    .where(and(eq(officialDraftResults.appId, appId), eq(officialDraftResults.year, year)))
    .orderBy(officialDraftResults.pickNumber)
  return rows as OfficialPick[]
}

async function _getOrCreateUser(auth: any) {
  const db = getDB()
  const clerkId = String(auth.userId)
  const profile = await getClerkProfile(clerkId)
  return await usersModel.findOrCreate(db, clerkId, {
    email: profile.email || `${clerkId}@clerk.local`,
    firstName: profile.firstName,
    lastName: profile.lastName,
  })
}

async function _getUserPicks(userId: number, appId: number, year: number): Promise<Pick[]> {
  const db = getDB()
  const rows = await db
    .select()
    .from(draftPicks)
    .where(
      and(eq(draftPicks.userId, userId), eq(draftPicks.appId, appId), eq(draftPicks.year, year))
    )
    .orderBy(draftPicks.pickNumber)
  return rows as Pick[]
}

// ─── Official picks sync (multi-source: ESPN Core, ESPN Site, ESPN Alternate) ───

async function syncOfficialPicks(
  appId: number,
  year: number
): Promise<{ synced: number; source: string; error?: string }> {
  try {
    const { syncOfficialPicksFromMultipleSources } = await import('../services/draft-auto.js')
    const result = await syncOfficialPicksFromMultipleSources(appId, year)
    if (result.synced > 0) {
      return { synced: result.synced, source: result.source }
    }
    return {
      synced: 0,
      source: 'none',
      error:
        'No first-round picks from any source (ESPN Core, ESPN Site, ESPN Alternate). Try again during the live draft.',
    }
  } catch (err: any) {
    return { synced: 0, source: 'none', error: err?.message ?? 'Unknown error during sync' }
  }
}

// ─── Controller ───────────────────────────────────────────────────────────────

export const adminController = new Elysia({ prefix: '/admin' })
  .onBeforeHandle(async (ctx: any) => {
    const authResult = authGuard(ctx)
    if (authResult) {
      return authResult
    }

    const auth = ctx.auth()
    const userId = String(auth?.userId ?? '')
    console.log('[ADMIN] Checking admin access', {
      userId,
      sessionClaims: auth?.sessionClaims ?? null,
    })
    if (!(await isAdminUserId(userId))) {
      ctx.set.status = 403
      ctx.set.headers['Content-Type'] = 'text/html'
      return `<!DOCTYPE html><html><body style="font-family:sans-serif;max-width:500px;margin:80px auto;padding:20px;text-align:center">
        <h1 style="font-size:22px;font-weight:bold;color:#111">Access Denied</h1>
        <p style="color:#666;margin-top:8px">You don't have admin access. Your email must be in ADMIN_EMAILS.</p>
        <a href="/apps" style="color:#2563eb;margin-top:16px;display:inline-block">← Back to apps</a>
      </body></html>`
    }
  })

  // GET /admin/draft — redirect to current year
  .get('/draft', ({ redirect }) => redirect(`/admin/draft/${CURRENT_DRAFT_YEAR}`))

  // GET /admin/draft/:year — admin dashboard
  .get('/draft/:year', async (ctx: any) => {
    const year = parseYear(ctx.params?.year)
    if (year == null) {
      ctx.set.status = 404
      return 'Not found'
    }

    const app = await getApp()
    if (!app) {
      ctx.set.status = 404
      return 'App not found'
    }

    const [draftStarted, officialPicks, submissionsResult] = await Promise.all([
      getDraftStarted(app.id, year),
      getOfficialPicks(app.id, year),
      getDB()
        .select({ userId: draftPicks.userId, count: sql<number>`count(*)::int` })
        .from(draftPicks)
        .where(and(eq(draftPicks.appId, app.id), eq(draftPicks.year, year)))
        .groupBy(draftPicks.userId),
    ])

    const submissionCount = submissionsResult.filter((r) => r.count === 32).length
    const adminEmails = getAdminEmails()
    const clerkKey = process.env.CLERK_PUBLISHABLE_KEY
    const pastYears = [CURRENT_DRAFT_YEAR - 1, CURRENT_DRAFT_YEAR - 2, CURRENT_DRAFT_YEAR - 3]

    ctx.set.headers['Content-Type'] = 'text/html'
    return adminDashboardPage(
      officialPicks,
      draftStarted,
      year,
      submissionCount,
      adminEmails,
      clerkKey,
      pastYears
    )
  })

  // POST /admin/draft/:year/start — lock picks and mark draft started
  .post('/draft/:year/start', async (ctx: any) => {
    const year = parseYear(ctx.params?.year)
    if (year == null) {
      ctx.set.status = 404
      return 'Not found'
    }

    const app = await getApp()
    if (!app) {
      ctx.set.status = 404
      return 'App not found'
    }

    const db = getDB()
    const existing = await db
      .select()
      .from(draftSettings)
      .where(and(eq(draftSettings.appId, app.id), eq(draftSettings.year, year)))
      .limit(1)

    if (existing.length > 0) {
      await db
        .update(draftSettings)
        .set({ draftStartedAt: new Date() })
        .where(and(eq(draftSettings.appId, app.id), eq(draftSettings.year, year)))
    } else {
      await db.insert(draftSettings).values({ appId: app.id, year, draftStartedAt: new Date() })
    }

    // Clear any mock simulation state so live scoring uses real official results
    await db
      .delete(draftMockState)
      .where(and(eq(draftMockState.appId, app.id), eq(draftMockState.year, year)))

    return { ok: true, year }
  })

  // POST /admin/draft/:year/sync — pull live picks from ESPN
  .post('/draft/:year/sync', async (ctx: any) => {
    const year = parseYear(ctx.params?.year)
    if (year == null) {
      ctx.set.status = 404
      return 'Not found'
    }

    const app = await getApp()
    if (!app) {
      ctx.set.status = 404
      return 'App not found'
    }

    const [syncResult, draftStarted] = await Promise.all([
      syncOfficialPicks(app.id, year),
      getDraftStarted(app.id, year),
    ])
    const { synced, source, error } = syncResult
    const officialPicks = await getOfficialPicks(app.id, year)

    ctx.set.headers['Content-Type'] = 'text/html'
    const fragment = officialPicksEditorFragment(officialPicks, year, draftStarted)

    // Prepend a status banner
    const banner = error
      ? `<div class="mb-3 px-3 py-2 bg-red-50 border border-red-200 rounded text-sm text-red-700">⚠ Sync error: ${escapeHtmlInline(error)}</div>`
      : `<div class="mb-3 px-3 py-2 bg-green-50 border border-green-200 rounded text-sm text-green-700">✓ Synced ${synced} pick${synced === 1 ? '' : 's'} from ${escapeHtmlInline(source)}</div>`

    return banner + fragment
  })

  // GET /admin/draft/:year/official-picks — refresh editor fragment
  .get('/draft/:year/official-picks', async (ctx: any) => {
    const year = parseYear(ctx.params?.year)
    if (year == null) {
      ctx.set.status = 404
      return 'Not found'
    }

    const app = await getApp()
    if (!app) {
      ctx.set.status = 404
      return 'App not found'
    }

    const [officialPicks, draftStarted] = await Promise.all([
      getOfficialPicks(app.id, year),
      getDraftStarted(app.id, year),
    ])
    ctx.set.headers['Content-Type'] = 'text/html'
    return officialPicksEditorFragment(officialPicks, year, draftStarted)
  })

  // POST /admin/draft/:year/official-picks/:pickNumber — upsert one pick
  .post(
    '/draft/:year/official-picks/:pickNumber',
    {
      body: t.Object({
        playerName: t.Optional(t.String()),
        position: t.Optional(t.String()),
        teamName: t.Optional(t.String()),
      }),
    },
    async (ctx: any) => {
      const year = parseYear(ctx.params?.year)
      const pickNumber = Number(ctx.params?.pickNumber)
      if (year == null || !pickNumber || pickNumber < 1 || pickNumber > 32) {
        ctx.set.status = 400
        return 'Bad request'
      }

      const app = await getApp()
      if (!app) {
        ctx.set.status = 404
        return 'App not found'
      }

      const playerName = (ctx.body?.playerName as string)?.trim() || null
      const position = (ctx.body?.position as string)?.trim() || null
      const teamName =
        (ctx.body?.teamName as string)?.trim() || (getFirstRoundTeams(year)[pickNumber] ?? null)

      const db = getDB()
      const existing = await db
        .select()
        .from(officialDraftResults)
        .where(
          and(
            eq(officialDraftResults.appId, app.id),
            eq(officialDraftResults.year, year),
            eq(officialDraftResults.pickNumber, pickNumber)
          )
        )
        .limit(1)

      if (existing.length > 0) {
        await db
          .update(officialDraftResults)
          .set({ playerName, teamName })
          .where(
            and(
              eq(officialDraftResults.appId, app.id),
              eq(officialDraftResults.year, year),
              eq(officialDraftResults.pickNumber, pickNumber)
            )
          )
      } else if (playerName) {
        await db
          .insert(officialDraftResults)
          .values({ appId: app.id, year, pickNumber, playerName, teamName })
      }

      const updated = await db
        .select()
        .from(officialDraftResults)
        .where(
          and(
            eq(officialDraftResults.appId, app.id),
            eq(officialDraftResults.year, year),
            eq(officialDraftResults.pickNumber, pickNumber)
          )
        )
        .limit(1)

      const pick: OfficialPick | null = updated[0]
        ? { pickNumber, playerName: updated[0].playerName, teamName: updated[0].teamName, position }
        : null

      ctx.set.headers['Content-Type'] = 'text/html'
      return adminPickRow(pickNumber, teamName ?? `Pick ${pickNumber}`, pick, year)
    }
  )

  // DELETE /admin/draft/:year/official-picks/:pickNumber — clear one pick
  .delete(
    '/draft/:year/official-picks/:pickNumber',
    { params: t.Object({ year: t.String(), pickNumber: t.String() }) },
    async (ctx: any) => {
      const year = parseYear(ctx.params?.year)
      const pickNumber = Number(ctx.params?.pickNumber)
      if (year == null || !pickNumber) {
        ctx.set.status = 400
        return 'Bad request'
      }

      const app = await getApp()
      if (!app) {
        ctx.set.status = 404
        return 'App not found'
      }

      const db = getDB()
      await db
        .delete(officialDraftResults)
        .where(
          and(
            eq(officialDraftResults.appId, app.id),
            eq(officialDraftResults.year, year),
            eq(officialDraftResults.pickNumber, pickNumber)
          )
        )

      const teams = getFirstRoundTeams(year)
      ctx.set.headers['Content-Type'] = 'text/html'
      return adminPickRow(pickNumber, teams[pickNumber] ?? `Pick ${pickNumber}`, null, year)
    }
  )

  // POST /admin/draft/:year/refresh-players — upsert CBS consensus list from static data into DB
  .post('/draft/:year/refresh-players', async (ctx: any) => {
    const year = parseYear(ctx.params?.year)
    if (year == null) {
      ctx.set.status = 404
      return 'Not found'
    }

    const app = await getApp()
    if (!app) {
      ctx.set.status = 404
      return 'App not found'
    }

    const players = year === 2026 ? CONSENSUS_PLAYERS_2026 : []
    if (players.length === 0) {
      ctx.set.status = 400
      return { ok: false, error: `No static player data available for year ${year}` }
    }

    const db = getDB()
    await db
      .delete(draftablePlayers)
      .where(and(eq(draftablePlayers.appId, app.id), eq(draftablePlayers.year, year)))
    await db.insert(draftablePlayers).values(
      players.map((p) => ({
        appId: app.id,
        year,
        rank: p.rank,
        playerName: p.playerName,
        school: p.school,
        position: p.position,
      }))
    )

    return {
      ok: true,
      year,
      count: players.length,
      message: `Refreshed ${players.length} CBS players for ${year}`,
    }
  })

  // GET /admin/draft/:year/historical-winners — fragment for HTMX tab content
  .get('/draft/:year/historical-winners', async (ctx: any) => {
    const year = parseYear(ctx.params?.year)
    if (year == null || year >= CURRENT_DRAFT_YEAR || year < CURRENT_DRAFT_YEAR - 3) {
      ctx.set.status = 400
      return 'Invalid year for historical winners'
    }
    const app = await getApp()
    if (!app) {
      ctx.set.status = 404
      return 'App not found'
    }
    const db = getDB()
    const winners: HistoricalWinner[] = await db
      .select()
      .from(draftHistoricalWinners)
      .where(and(eq(draftHistoricalWinners.appId, app.id), eq(draftHistoricalWinners.year, year)))
      .orderBy(asc(draftHistoricalWinners.rank))
    ctx.set.headers['Content-Type'] = 'text/html'
    return historicalWinnersFragment(winners, year)
  })

  // POST /admin/draft/:year/historical-winners — add a winner
  .post('/draft/:year/historical-winners', async (ctx: any) => {
    const year = parseYear(ctx.params?.year)
    if (year == null || year >= CURRENT_DRAFT_YEAR || year < CURRENT_DRAFT_YEAR - 3) {
      ctx.set.status = 400
      return 'Invalid year'
    }
    const app = await getApp()
    if (!app) {
      ctx.set.status = 404
      return 'App not found'
    }
    const body = ctx.body as Record<string, string>
    const rank = parseInt(body.rank ?? '1')
    const name = (body.name ?? '').trim()
    const email = (body.email ?? '').trim() || null
    const score = body.score ? parseInt(body.score) : null
    if (!name || Number.isNaN(rank) || rank < 1 || rank > 3) {
      ctx.set.status = 400
      return 'Name and valid rank (1–3) required'
    }
    const db = getDB()
    await db
      .insert(draftHistoricalWinners)
      .values({ appId: app.id, year, rank, name, email, score })
    const winners: HistoricalWinner[] = await db
      .select()
      .from(draftHistoricalWinners)
      .where(and(eq(draftHistoricalWinners.appId, app.id), eq(draftHistoricalWinners.year, year)))
      .orderBy(asc(draftHistoricalWinners.rank))
    ctx.set.headers['Content-Type'] = 'text/html'
    return historicalWinnersFragment(winners, year)
  })

  // DELETE /admin/draft/:year/historical-winners/:id — remove a winner
  .delete('/draft/:year/historical-winners/:id', async (ctx: any) => {
    const year = parseYear(ctx.params?.year)
    const id = parseInt(ctx.params?.id ?? '')
    if (year == null || Number.isNaN(id)) {
      ctx.set.status = 400
      return 'Invalid params'
    }
    const app = await getApp()
    if (!app) {
      ctx.set.status = 404
      return 'App not found'
    }
    const db = getDB()
    await db
      .delete(draftHistoricalWinners)
      .where(and(eq(draftHistoricalWinners.id, id), eq(draftHistoricalWinners.appId, app.id)))
    const winners: HistoricalWinner[] = await db
      .select()
      .from(draftHistoricalWinners)
      .where(and(eq(draftHistoricalWinners.appId, app.id), eq(draftHistoricalWinners.year, year)))
      .orderBy(asc(draftHistoricalWinners.rank))
    ctx.set.headers['Content-Type'] = 'text/html'
    return historicalWinnersFragment(winners, year)
  })

function escapeHtmlInline(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
