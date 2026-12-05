/** PostgreSQL admission, dispatch, and run settlement. @module */
import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { HarnessError } from '@deepseek-ai/dsh-error'

/** Authenticated callers submit one prompt with a key scoped to a workspace and logical Session. */
export interface RunAddress {
  workspace: string
  session: string
  key: string
}

/** Text to submit once under an authenticated request address. */
export interface Input extends RunAddress {
  prompt: string
}

/** Committed receipt and current execution attempt for an accepted prompt. */
export interface Run {
  id: string
  owner: string
  workspace: string
  session: string
  prompt: string
  digest: string
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
  attempt: number
  cancelled: boolean
  result: string | null
  error: string | null
  draft: string
}

/** Owns the PostgreSQL connection until Session persistence and settlement finish. */
export interface ClaimedRun {
  run: Run
  connection: PoolClient
  signal: AbortSignal
  release(): Promise<void>
}

/** Timing from one successful claim, measured on the dispatching process. */
export interface ClaimTiming {
  owner: string
  totalMs: number
  connectionMs: number
  selectionMs: number
  advisoryMs: number
  updateMs: number
  poolTotal: number
  poolWaiting: number
  candidates: number
  misses: number
}

const schema = `
  CREATE TABLE IF NOT EXISTS dsh_durable_runs (
    id uuid PRIMARY KEY,
    position bigserial NOT NULL UNIQUE,
    owner text NOT NULL,
    workspace text NOT NULL,
    session text NOT NULL,
    key text NOT NULL,
    digest text NOT NULL,
    prompt text NOT NULL,
    status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
    attempt integer NOT NULL DEFAULT 0,
    cancelled boolean NOT NULL DEFAULT false,
    result text,
    error text,
    draft text NOT NULL DEFAULT '',
    UNIQUE (owner, workspace, session, key)
  );
  CREATE INDEX IF NOT EXISTS dsh_durable_ready ON dsh_durable_runs (owner, workspace, session, position)
    WHERE status IN ('queued', 'running');
  CREATE TABLE IF NOT EXISTS dsh_durable_sessions (
    id text PRIMARY KEY,
    header text NOT NULL,
    inherited integer NOT NULL,
    cursor integer NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS dsh_durable_events (
    session text NOT NULL REFERENCES dsh_durable_sessions (id),
    seq integer NOT NULL,
    event text NOT NULL,
    PRIMARY KEY (session, seq)
  );`

/**
 * Derive the physical DSH Session identity for a Run attempt.
 * @param run - committed Run identity and nonzero attempt number.
 * @returns the Session identity shared by all executions that inspect this attempt.
 */
export const attemptSession = (run: Pick<Run, 'id' | 'attempt'>): SessionId => SessionId(`durable-${run.id}-${run.attempt}`)

interface ClaimCandidate {
  id: string
  lock: string
}

/** Stores Run admission and settlement in PostgreSQL independently of process state. */
export class RunDatabase {
  constructor(readonly pool: Pool, private readonly observeClaim?: (timing: ClaimTiming) => void) {}

  /**
   * Create the Run and Session tables under a transaction-scoped initialization lock.
   * @returns resolves after the database can accept Runs.
   */
  async initialize(): Promise<void> {
    const connection = await this.pool.connect()
    try {
      await connection.query('BEGIN')
      await connection.query("SELECT pg_advisory_xact_lock(hashtextextended('dsh-durable-schema-v1', 0))")
      await connection.query(schema)
      await connection.query('COMMIT')
    } catch (error) {
      await connection.query('ROLLBACK')
      throw error
    } finally {
      connection.release()
    }
  }

  /**
   * Commit a request or return its existing receipt.
   * @param owner - owner resolved from the API credential.
   * @param input - validated queue address, request key, and prompt.
   * @returns the committed Run. A different prompt with the same key rejects.
   */
  async submit(owner: string, input: Input): Promise<Run> {
    const digest = createHash('sha256').update(input.prompt).digest('hex')
    const values = [owner, input.workspace, input.session, input.key, digest, input.prompt, randomUUID()]
    const { rows } = await this.pool.query<Run>(`
      INSERT INTO dsh_durable_runs (owner, workspace, session, key, digest, prompt, id)
      VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (owner, workspace, session, key)
      DO UPDATE SET key = EXCLUDED.key WHERE dsh_durable_runs.digest = EXCLUDED.digest
      RETURNING *`, values)
    if (rows[0] === undefined) throw new HarnessError('Request key already identifies different input', 'DURABLE_INPUT_CONFLICT')
    return rows[0]
  }

  /**
   * Read an owner-visible Run.
   * @param owner - owner resolved from the API credential.
   * @param id - requested Run UUID.
   * @returns the receipt, or undefined outside the owner scope.
   */
  async get(owner: string, id: string): Promise<Run | undefined> {
    const { rows } = await this.pool.query<Run>('SELECT * FROM dsh_durable_runs WHERE owner=$1 AND id=$2', [owner, id])
    return rows[0]
  }

  /**
   * Look up an accepted prompt without resubmitting it or supplying its text.
   * @param owner - owner resolved from the API credential.
   * @param address - workspace, logical Session, and original request key.
   * @returns the committed receipt, or undefined outside the owner scope.
   */
  async receipt(owner: string, address: RunAddress): Promise<Run | undefined> {
    const { rows } = await this.pool.query<Run>(`
      SELECT * FROM dsh_durable_runs WHERE owner=$1 AND workspace=$2 AND session=$3 AND key=$4`,
    [owner, address.workspace, address.session, address.key])
    return rows[0]
  }

  /**
   * Cancel a queued Run or record cancellation for its live worker.
   * @param owner - owner resolved from the API credential.
   * @param id - requested Run UUID.
   * @returns the committed receipt, or undefined outside the owner scope.
   */
  async cancel(owner: string, id: string): Promise<Run | undefined> {
    const { rows } = await this.pool.query<Run>(`
      UPDATE dsh_durable_runs SET cancelled = status IN ('queued', 'running') OR cancelled,
        status = CASE WHEN status='queued' THEN 'cancelled' ELSE status END
      WHERE owner=$1 AND id=$2 RETURNING *`, [owner, id])
    return rows[0]
  }

  /**
   * Reserve one Run per available logical Session, up to the free worker slots.
   * @param owned - Run IDs already held by this worker.
   * @param limit - maximum number of claims to return.
   * @returns claims with their write-owning connections and release operations.
   */
  async claim(owned: readonly string[], limit: number): Promise<ClaimedRun[]> {
    const started = performance.now()
    const { rows } = await this.pool.query<ClaimCandidate>(`
      SELECT candidate.id, json_build_array(owner, workspace, session)::text AS lock
      FROM (SELECT DISTINCT ON (owner, workspace, session) id, owner, workspace, session, position
        FROM dsh_durable_runs WHERE status IN ('queued', 'running') ORDER BY owner, workspace, session, position) candidate
      WHERE NOT (candidate.id = ANY($1::uuid[]))
      ORDER BY position`, [owned])
    const selectionMs = performance.now() - started
    const claims: ClaimedRun[] = []
    for (let offset = 0; offset < rows.length && claims.length < limit;) {
      const candidates = rows.slice(offset, offset + limit - claims.length)
      offset += candidates.length
      const outcomes = await Promise.allSettled(candidates.map(candidate => this.claimCandidate(candidate, selectionMs, rows.length)))
      const errors: unknown[] = []
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') errors.push(outcome.reason)
        else if (outcome.value !== undefined) claims.push(outcome.value)
      }
      if (errors.length > 0) {
        // Leave the accepted records recoverable and release every lease before reporting the failure.
        const released = await Promise.allSettled(claims.map(claim => claim.release()))
        for (const outcome of released) {
          if (outcome.status === 'rejected') errors.push(outcome.reason)
        }
        throw new AggregateError(errors, 'Durable Run claim failed')
      }
    }
    return claims
  }

  private async claimCandidate(candidate: ClaimCandidate, selectionMs: number, candidates: number): Promise<ClaimedRun | undefined> {
    const started = performance.now()
    const poolTotal = this.pool.totalCount
    const poolWaiting = this.pool.waitingCount
    const connection = await this.pool.connect()
    const connected = performance.now()
    const lost = new AbortController()
    const onConnectionError = (error: Error) => { lost.abort(error) }
    connection.on('error', onConnectionError)
    let transferred = false
    let clean = false
    const unlock = async () => {
      if (lost.signal.aborted) return false
      const result = await connection.query<{ unlocked: boolean }>(
        'SELECT pg_advisory_unlock(hashtextextended($1, 1)) AS unlocked', [candidate.lock])
      return result.rows[0]?.unlocked === true
    }
    const releaseConnection = (reusable: boolean) => {
      connection.off('error', onConnectionError)
      connection.release(!reusable || lost.signal.aborted)
    }
    try {
      const held = await connection.query<{ held: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 1)) AS held', [candidate.lock])
      const locked = performance.now()
      if (held.rows[0]?.held !== true) {
        clean = true
        return undefined
      }
      const claimed = await connection.query<Run>(`
        UPDATE dsh_durable_runs SET status='running'
        WHERE id=$1 AND status IN ('queued', 'running') RETURNING *`, [candidate.id])
      const run = claimed.rows[0]
      if (run === undefined) {
        clean = await unlock()
        return undefined
      }
      const finished = performance.now()
      this.observeClaim?.({ owner: run.owner, totalMs: selectionMs + finished - started, connectionMs: connected - started,
        selectionMs, advisoryMs: locked - connected, updateMs: finished - locked, poolTotal, poolWaiting, candidates, misses: 0 })
      transferred = true
      let releasing: Promise<void> | undefined
      return {
        run,
        connection,
        signal: lost.signal,
        release() {
          return releasing ??= (async () => {
            let reusable = false
            try {
              reusable = await unlock()
            } finally {
              releaseConnection(reusable)
            }
          })()
        },
      }
    } finally {
      if (!transferred) releaseConnection(clean)
    }
  }

  /**
   * Reserve a fresh attempt after a replacement worker has checked the prior result.
   * @param claim - exclusive Run claim.
   * @returns the committed attempt, or the cancelled Run if cancellation won.
   */
  async next(claim: ClaimedRun): Promise<Run> {
    const { rows } = await claim.connection.query<Run>(`
      UPDATE dsh_durable_runs SET attempt=attempt+1, draft='' WHERE id=$1 AND status='running' AND NOT cancelled RETURNING *`, [claim.run.id])
    return rows[0] ?? { ...claim.run, cancelled: true }
  }

  /**
   * Observe a cancellation while the worker still holds the Run claim.
   * @param id - identity of the claimed Run.
   * @returns whether the API accepted cancellation.
   */
  async isCancelled(id: string): Promise<boolean> {
    const { rows } = await this.pool.query<{ cancelled: boolean }>('SELECT cancelled FROM dsh_durable_runs WHERE id=$1', [id])
    return rows[0]?.cancelled === true
  }

  /**
   * Read cancellations for the Worker’s currently executing Runs in one statement.
   * @param ids - IDs of Runs executing in this Worker.
   * @returns the subset whose cancellation has been committed.
   */
  async cancelled(ids: readonly string[]): Promise<string[]> {
    const { rows } = await this.pool.query<{ id: string }>(
      'SELECT id FROM dsh_durable_runs WHERE id=ANY($1::uuid[]) AND cancelled', [ids])
    return rows.map(row => row.id)
  }

  /**
   * Settle a Run through its write-owning connection.
   * @param claim - exclusive Run claim.
   * @param status - worker-observed terminal status, subject to committed user cancellation.
   * @param value - assistant text, failure code, or null after cancellation.
   * @returns resolves after PostgreSQL commits the result.
   */
  async finish(claim: ClaimedRun, status: 'done' | 'failed' | 'cancelled', value: string | null): Promise<void> {
    await claim.connection.query(`
      UPDATE dsh_durable_runs SET status=CASE WHEN cancelled THEN 'cancelled' ELSE $2 END,
        result=CASE WHEN NOT cancelled AND $2='done' THEN $3 END, draft='',
        error=CASE WHEN NOT cancelled AND $2='failed' THEN $3 END
      WHERE id=$1 AND status='running'`, [claim.run.id, status, value])
  }

  /**
   * Publish replaceable assistant text for the current attempt.
   * @param claim - exclusive Run claim.
   * @param run - the running attempt.
   * @param draft - cumulative assistant text.
   * @returns resolves after PostgreSQL accepts the draft.
   */
  async publishDraft(claim: ClaimedRun, run: Run, draft: string): Promise<void> {
    await claim.connection.query(`
      UPDATE dsh_durable_runs SET draft=$3 WHERE id=$1 AND attempt=$2 AND status='running'`, [run.id, run.attempt, draft])
  }

  /**
   * Read one page of an attempt log for the authorized Run stream.
   * @param run - Run already admitted by the caller’s account query.
   * @param offset - first Session event to consider.
   * @returns up to 100 committed events in sequence order.
   */
  async events(run: Run, offset: number): Promise<SessionEvent[]> {
    if (run.attempt === 0) return []
    const { rows } = await this.pool.query<{ event: string }>(`
      SELECT event FROM dsh_durable_events WHERE session=$1 AND seq >= $2 ORDER BY seq LIMIT 100`, [attemptSession(run), offset])
    return rows.map(row => JSON.parse(row.event) as SessionEvent)
  }
}
